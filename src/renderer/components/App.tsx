import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { PaperwrightApi } from '../../shared/ipc';
import { getBrowserPdfEngine } from '../pdf/pdfjs-browser';
import { DocumentController } from '../state/document-controller';
import { DocumentStore } from '../state/document-store';
import { openFiles, readBrowserFiles, type OpenFileInput } from '../state/open-files';
import { ViewRegistry } from '../state/view-registry';
import { InfoPanel } from './InfoPanel';
import { ANNOTATION_COLORS, PageToolbar } from './PageToolbar';
import { ConfirmCloseDialog, ConflictDialog, ExtractDialog, MergeDialog, SplitDialog, ReplacePagesDialog } from './PageDialogs';
import { CropDialog, ResizeDialog } from './PageSetupDialogs';
import { AccessibilityDialog } from './AccessibilityDialog';
import { PreflightDialog } from './PreflightDialog';
import { AttachmentsDialog } from './AttachmentsDialog';
import { OcrDialog, type BatchOcrOutcome } from './OcrDialog';
import { ConvertDialog } from './ConvertDialog';
import { ShortcutsDialog } from './ShortcutsDialog';
import type { Command } from './commands';
import { comboOf, commandFor } from '../../shared/shortcuts';
import { PrintDialog } from './PrintDialog';
import { drawSheet, prepareSheets } from '../print/print-sheets';
import { CompareSession } from '../compare/run-compare';
import { CompareDialog } from './CompareDialog';
import { compareDenial } from '../../engine/security/permissions';
import { TiffWriter } from '../../engine/image/tiff';
import { convertPdfTo, importFiles as runImport, renderPageImage } from '../convert/run-convert';
import { ocrDocument } from '../ocr/run-ocr';
import { ocrBridge } from '../ocr/bridge';
import { BatchDialog } from './BatchDialog';
import { SearchPanel } from './SearchPanel';
import { indexSources, updateIndex } from './search-index';
import { AddLinkDialog, ShapesPanel, colourOf, type ShapeStyle } from './ShapesPanel';
import { selectedTextAreas, type LinkArea } from '../viewer/selected-areas';
import { MeasurePanel, type MeasureConfig } from './MeasurePanel';
import { MeasureLayer, type MeasureTool } from '../viewer/measure-layer';
import { measurementsCsv, type MeasureKind } from '../../engine/edit';
import { searchSources, type SearchSource } from '../../engine/search/multi-search';
import type { SourceFacts } from '../../engine/search/filters';
import { clearHighlights, highlightPage, scrollToCurrent } from '../viewer/search-highlight';
import { isEncrypted } from '../../engine/security/document';
import { denial, textCopyDenial } from '../../engine/security/permissions';
import { openFileBytes } from '../state/open-files';
import { DEFAULT_PREFERENCES, PANEL_MIN } from '../../shared/preferences';
import { PreferencesClient } from '../state/preferences-client';
import { applyAppearance, readSystemSettings, resolveAppearance, watchSystemSettings } from '../state/appearance';
import { AutosaveService, describeRecovery } from '../state/autosave';
import { PreferencesDialog, RecentDialog, RecentList, RecoveryDialog } from './DesktopDialogs';
import { Splitter } from './Splitter';
import type { RecentDocument, RecoverableDocument } from '../../shared/ipc';
import { batesBatch, batesIndexCsv, stepsBatch, type EditOperation } from '../../engine/edit';
import { PdfaDialog } from './PdfaDialog';
import { ColourDialog } from './ColourDialog';
import { TransparencyDialog } from './TransparencyDialog';
import { familyFiles, familyOfFont, installedFonts, stampWithFonts } from './installed-fonts';
import { HeaderFooterDialog, HiddenDataDialog, OptimizeDialog, MarkTextDialog, RemoveWatermarkDialog, ReplaceTextDialog, WatermarkDialog } from './StampDialogs';
import { BookmarksPanel } from './BookmarksPanel';
import { LinksDialog } from './LinksDialog';
import { AddPictureDialog, BackgroundDialog } from './ImageDialogs';
import { PageLabelsDialog } from './PageLabelsDialog';
import { DestinationsDialog } from './DestinationsDialog';
import { CropPictureDialog } from './CropPictureDialog';
import type { ObjectInfo } from '../../engine/edit';
import { TextEditLayer } from '../viewer/text-edit-layer';
import { ObjectEditLayer } from '../viewer/object-edit-layer';
import { WatermarkPickLayer, type PickSelection } from '../viewer/watermark-pick-layer';
import { WatermarkPickPanel } from './WatermarkPickPanel';
import { FormLayer } from '../viewer/form-layer';
import { AnnotationLayer, isShapeTool, type AnnotationTool, type RedactionMark } from '../viewer/annotation-layer';
import { CommentsPanel } from './CommentsPanel';
import { defaultEditRunner, formatPageLabel, type PageLabelRange, type FormFieldInfo, type FormReach, type HiddenItem, type MarkMatches, type MarkScope, type NewFieldType, type StampArt, type StampSpec, type WatermarkListing } from '../../engine/edit';
import { CertificateDialog, ConfirmDialog, OutputProtectionDialog, PasswordDialog, ProtectDialog } from './SecurityDialogs';
import { SignDialog, SignaturesDialog } from './SignatureDialogs';
import { addTrustedFromFile, describeTrusted, removeTrusted, type TrustedInfo } from '../state/trust-store';
import { scanSignatures } from '../state/open-files';
import { printDenial, protectionDenial } from '../../engine/security/permissions';
import type { OutputChoice } from '../state/document-controller';
import { setCertificateAsker, setPasswordAsker } from '../state/open-files';
import { FieldsDialog, FormDataDialog, NewFieldDialog } from './FormDialogs';
import { CustomStampDialog } from './CustomStampDialog';
import { TabBar } from './TabBar';
import { Toolbar } from './Toolbar';

const factsOf = (info: { title: string | null; author: string | null; subject: string | null; keywords: string | null; creationDate: string | null; modificationDate: string | null }): SourceFacts => ({
  title: info.title,
  author: info.author,
  subject: info.subject,
  keywords: info.keywords,
  creationDate: info.creationDate,
  modificationDate: info.modificationDate,
});

async function annotationPagesOf(bytes: Uint8Array | null, types: string[]): Promise<Set<number>> {
  if (!bytes) throw new Error('The annotations of this document are not available.');
  const list = await defaultEditRunner().listAnnotations(bytes);
  return new Set(list.filter((a) => types.includes(a.subtype)).map((a) => a.page + 1));
}

declare global {
  interface Window {
    /** Present only inside Electron (exposed by the preload script). */
    paperwright?: PaperwrightApi;
  }
}

function hasFiles(event: DragEvent | React.DragEvent): boolean {
  return Array.from(event.dataTransfer?.types ?? []).includes('Files');
}

export function App() {
  const store = useMemo(() => new DocumentStore(), []);
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const pageParentRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [measureTool, setMeasureTool] = useState<MeasureTool | null>(null);
  const [measureCfg, setMeasureCfg] = useState<MeasureConfig>({ unit: 'in', decimals: 2, scale: null, scaleLabel: 'page at printed size' });
  const [measureCal, setMeasureCal] = useState<number | null>(null);
  const [measureNote, setMeasureNote] = useState<string | null>(null);
  const measureLayerRef = useRef<MeasureLayer | null>(null);
  const measureCtx = useRef({ cfg: measureCfg });
  measureCtx.current = { cfg: measureCfg };
  const [searchFiles, setSearchFiles] = useState<Array<{ key: string; name: string; data: Uint8Array; fileId: string }>>([]);
  /** The match the reader went to: marked in the pages while it is on screen. */
  const searchMark = useRef<{ docId: string; page: number; occurrence: number; query: string; matchCase: boolean; wholeWord: boolean; regex: boolean; navigated: boolean } | null>(null);
  const [searchTick, setSearchTick] = useState(0);
  const thumbParentRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const registryRef = useRef<ViewRegistry | null>(null);
  const [, bump] = useState(0);
  const prefsClient = useMemo(() => new PreferencesClient(() => window.paperwright), []);
  const prefs = useSyncExternalStore(prefsClient.subscribe, prefsClient.getSnapshot);
  const keepBackup = prefs.keepBackup;
  const setKeepBackup = (on: boolean): void => void prefsClient.set({ keepBackup: on });
  const keepBackupRef = useRef(keepBackup);
  keepBackupRef.current = keepBackup;
  const [outputAsk, setOutputAsk] = useState<{ message: string; resolve(value: OutputChoice | null): void } | null>(null);
  const [confirmAsk, setConfirmAsk] = useState<{ message: string; okLabel: string; resolve(value: boolean): void } | null>(null);
  const controller = useMemo(
    () =>
      new DocumentController({
        engine: getBrowserPdfEngine(),
        store,
        api: () => window.paperwright,
        keepBackup: () => keepBackupRef.current,
        askOutputProtection: (message) => new Promise<OutputChoice | null>((resolve) => setOutputAsk({ message, resolve })),
        confirm: (message, okLabel) => new Promise<boolean>((resolve) => setConfirmAsk({ message, okLabel, resolve })),
      }),
    [store],
  );
  const [ocrTags, setOcrTags] = useState(false);
  type Modal = { kind: 'print' | 'replace-pages' | 'extract' | 'split' | 'merge' | 'crop' | 'links' | 'page-labels' | 'destinations' | 'add-picture' | 'background' | 'resize' | 'header-footer' | 'page-numbers' | 'watermark' | 'remove-watermark' | 'replace-text' | 'mark-text' | 'hidden-data' | 'optimize' | 'accessibility' | 'preflight' | 'pdfa' | 'colour' | 'transparency' | 'attachments' | 'ocr' | 'convert' | 'compare' | 'batch' | 'fields' | 'form-data' | 'protect' | 'signatures' | 'sign' | 'stamp-custom' } | { kind: 'close'; id: string } | { kind: 'crop-picture'; page: number; object: ObjectInfo } | null;
  const [modal, setModal] = useState<Modal>(null);
  const [linksPageSize, setLinksPageSize] = useState<{ width: number; height: number } | null>(null);
  const modalOpenRef = useRef(false);
  modalOpenRef.current = modal !== null;
  const [dragging, setDragging] = useState(false);
  const [showInfo, setShowInfo] = useState(false);
  const showThumbs = !prefs.sidebarHidden;
  const setShowThumbs = useCallback(
    (value: boolean | ((current: boolean) => boolean)) => {
      const next = typeof value === 'function' ? value(!prefsClient.getSnapshot().sidebarHidden) : value;
      void prefsClient.set({ sidebarHidden: !next });
    },
    [prefsClient],
  );
  const [editText, setEditText] = useState(false);
  const [addText, setAddText] = useState(false);
  const [editObjects, setEditObjects] = useState(false);
  const [sidebarTab, setSidebarTab] = useState<'pages' | 'bookmarks' | 'comments' | 'search'>('pages');
  const [commentBar, setCommentBar] = useState(false);
  const [annotTool, setAnnotTool] = useState<AnnotationTool | null>(null);
  const [marks, setMarks] = useState<{ key: string; list: RedactionMark[] }>({ key: '', list: [] });
  const [hidden, setHidden] = useState<HiddenItem[] | null>(null);
  const [watermarks, setWatermarks] = useState<WatermarkListing | null>(null);
  const [pickMode, setPickMode] = useState(false);
  const [pickSel, setPickSel] = useState<PickSelection | null>(null);
  const [pickScope, setPickScope] = useState<MarkScope>('selected');
  const [pickReach, setPickReach] = useState<FormReach>('instance');
  // off until asked for: a preview laid over the page made the selected object look removed (owner report, Windows, 24a47c3)
  const [pickPreview, setPickPreview] = useState(false);
  const pickCanvasRef = useRef<HTMLCanvasElement>(null);
  const [pickMatches, setPickMatches] = useState<MarkMatches | null>(null);
  const [pickProblem, setPickProblem] = useState<string | null>(null);
  const [annotColor, setAnnotColor] = useState('Yellow');
  const [annotOpacity, setAnnotOpacity] = useState(1);
  const [stampChoice, setStampChoice] = useState('');
  /** What the stamp tool will place right now (empty until the choice, a custom wording or a picture is ready). */
  const [stampArmed, setStampArmed] = useState('');
  const stampRequest = useRef(0);
  const stampArtRef = useRef<StampArt | null>(null);
  const pictureInput = useRef<HTMLInputElement>(null);
  const author = prefs.author;
  const setAuthor = (name: string): void => void prefsClient.set({ author: name });
  const colorTouched = useRef(false);
  const annotStyle = useRef({ color: ANNOTATION_COLORS[0]!.value, opacity: 1, author: 'Reviewer' });
  annotStyle.current = { color: (ANNOTATION_COLORS.find((c) => c.name === annotColor) ?? ANNOTATION_COLORS[0]!).value, opacity: annotOpacity, author: author.trim() || 'Reviewer' };

  // Create the registry once the host elements exist.
  useEffect(() => {
    const pageParent = pageParentRef.current;
    const thumbParent = thumbParentRef.current;
    if (!pageParent || !thumbParent) return;
    const registry = new ViewRegistry(pageParent, thumbParent);
    registryRef.current = registry;
    const unsubscribe = registry.subscribe(() => bump((n) => n + 1));
    // Edited documents are updated in place instead of being rebuilt.
    const unsubscribeViews = store.onViewChange(registry.handleViewChange);
    registry.sync(store.getSnapshot());
    return () => {
      unsubscribe();
      unsubscribeViews();
      registry.destroyAll();
      registryRef.current = null;
      void store.closeAll();
    };
  }, [store]);

  useEffect(() => {
    registryRef.current?.sync(snapshot);
  }, [snapshot]);

  const dirtyCount = snapshot.documents.filter((d) => d.editState?.dirty === true).length;
  useEffect(() => {
    try {
      void window.paperwright?.reportDirtyCount(dirtyCount)?.catch(() => undefined);
    } catch {
      /* reporting is best effort and must never take the interface down */
    }
  }, [dirtyCount]);

  const openInput = useCallback(
    async (files: OpenFileInput[]) => {
      if (files.length > 0) await openFiles(getBrowserPdfEngine(), store, files);
    },
    [store],
  );

  const handleOpen = useCallback(async () => {
    const api = window.paperwright;
    if (api) {
      const result = await api.openPdfFiles();
      if (result.canceled) return;
      const good: OpenFileInput[] = [];
      const problems: string[] = [];
      for (const file of result.files) {
        if (file.ok) good.push({ name: file.name, data: file.data, fileId: file.fileId });
        else problems.push(`${file.name}: ${file.message}`);
      }
      await openInput(good);
      if (problems.length > 0) store.setNotice(problems.join('\n'));
    } else {
      fileInputRef.current?.click(); // plain-browser fallback (development and tests)
    }
  }, [openInput, store]);

  const handleDrop = useCallback(
    async (event: React.DragEvent) => {
      event.preventDefault();
      setDragging(false);
      const files = Array.from(event.dataTransfer.files);
      if (files.length > 0) await openInput(await readBrowserFiles(files));
    },
    [openInput],
  );

  // --- desktop experience: appearance, recovery copies, recent documents, session ---
  const [system, setSystem] = useState(() => readSystemSettings());
  useEffect(() => watchSystemSettings(() => setSystem(readSystemSettings())), []);
  useEffect(() => {
    applyAppearance(document.documentElement, resolveAppearance(prefs, system));
  }, [prefs.theme, prefs.highContrast, prefs.accent, prefs.uiScale, system]); // eslint-disable-line react-hooks/exhaustive-deps
  const [desktopModal, setDesktopModal] = useState<'prefs' | 'recent' | 'shortcuts' | null>(null);
  modalOpenRef.current = modal !== null || desktopModal !== null;
  const [recent, setRecent] = useState<RecentDocument[] | null>(null);
  const [recoverable, setRecoverable] = useState<RecoverableDocument[] | null>(null);
  const [recoveryBusy, setRecoveryBusy] = useState(false);
  const [startupDone, setStartupDone] = useState(false);
  const [previewWidth, setPreviewWidth] = useState<number | null>(null);
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth);
  useEffect(() => {
    const onResize = (): void => setViewportWidth(window.innerWidth);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  const autosave = useMemo(() => new AutosaveService({ store, api: () => window.paperwright, seconds: () => prefsClient.getSnapshot().autosaveSeconds }), [store, prefsClient]);
  useEffect(() => {
    autosave.start();
    return () => autosave.stop();
  }, [autosave]);
  useEffect(() => {
    autosave.check();
  }, [autosave, prefs.autosaveSeconds]);
  const recoveryState = useSyncExternalStore(autosave.subscribe, () => autosave.stateOf(store.getSnapshot().activeId ?? ''));

  // However wide the stored width is, the page area keeps room (a larger interface scale or a smaller window leaves less).
  const maxPanelWidth = Math.floor(viewportWidth / prefs.uiScale) - 380;
  const panelWidth = Math.max(PANEL_MIN, Math.min(maxPanelWidth, previewWidth ?? (sidebarTab === 'pages' ? prefs.thumbsWidth : prefs.sidebarWidth)));

  const refreshRecent = useCallback(async () => {
    const api = window.paperwright;
    if (!api) return;
    try {
      setRecent(await api.listRecent());
    } catch {
      setRecent([]);
    }
  }, []);

  const openFromResult = useCallback(
    async (file: import('../../shared/ipc').PdfFileResult, extra: { unsaved?: boolean; saveAsOnly?: boolean } = {}): Promise<boolean> => {
      if (!file.ok) {
        store.setNotice(`${file.name}: ${file.message}`);
        return false;
      }
      const failure = await openFileBytes(getBrowserPdfEngine(), store, { name: file.name, data: file.data, fileId: file.fileId, ...extra });
      if (failure) store.setNotice(`${failure.name}: ${failure.message}`);
      return failure === null;
    },
    [store],
  );

  // PDFs opened from Windows (double-click, "Open with"). One batch at a time, so a file that is still opening is recognized when it is asked for again.
  const launchQueue = useRef<Promise<void>>(Promise.resolve());
  const openLaunchFiles = useCallback((): Promise<void> => {
    const run = async (): Promise<void> => {
      const api = window.paperwright;
      if (!api) return;
      const problems: string[] = [];
      try {
        for (const { file, sameFileIds } of await api.takeLaunchFiles()) {
          if (!file.ok) {
            problems.push(`${file.name}: ${file.message}`);
            continue;
          }
          // Already open: show that tab. A second tab of the same file could overwrite the first one's changes.
          const open = store.getSnapshot().documents.find((d) => d.fileId && sameFileIds.includes(d.fileId));
          if (open) {
            store.activate(open.id);
            await api.closeFile(file.fileId);
          } else await openInput([{ name: file.name, data: file.data, fileId: file.fileId }]);
        }
      } catch (error) {
        problems.push(error instanceof Error ? error.message : String(error));
      }
      if (problems.length > 0) store.setNotice(problems.join('\n'));
    };
    launchQueue.current = launchQueue.current.then(run);
    return launchQueue.current;
  }, [store, openInput]);
  useEffect(() => window.paperwright?.onLaunchFiles(() => void openLaunchFiles()), [openLaunchFiles]);

  const startedRef = useRef(false);
  useEffect(() => {
    if (startedRef.current) return;
    startedRef.current = true;
    void (async () => {
      const api = window.paperwright;
      try {
        const loaded = await prefsClient.load();
        if (api) {
          const found = await api.recoveryList();
          if (found.length > 0) setRecoverable(found);
          if (loaded.restoreSession) {
            const restored = await api.restoreSession();
            const notes: string[] = [];
            for (const f of restored.files) {
              if (f.ok) await openInput([{ name: f.name, data: f.data, fileId: f.fileId }]);
              else notes.push(`${f.name}: ${f.message}`);
            }
            if (notes.length > 0) store.setNotice(`Some documents from last time could not be opened.\n${notes.join('\n')}`);
          }
          await openLaunchFiles();
          await refreshRecent();
        }
      } catch (error) {
        store.setNotice(error instanceof Error ? error.message : String(error));
      } finally {
        setStartupDone(true);
      }
    })();
  }, [prefsClient, store, openInput, openLaunchFiles, refreshRecent]);

  // The main process keeps the list of open documents so they can be opened again at the next start.
  const openFileIds = snapshot.documents.flatMap((d) => (d.fileId && !d.saveAsOnly ? [d.fileId] : [])).join(',');
  useEffect(() => {
    if (!startupDone) return;
    void window.paperwright?.reportOpenDocuments(openFileIds === '' ? [] : openFileIds.split(',')).catch(() => undefined);
  }, [openFileIds, startupDone]);
  useEffect(() => {
    if (startupDone && snapshot.documents.length === 0) void refreshRecent();
  }, [startupDone, snapshot.documents.length, refreshRecent]);

  const recoverOne = useCallback(
    async (id: string): Promise<void> => {
      const api = window.paperwright;
      if (!api) return;
      const got = await api.recoveryOpen(id);
      if (!got.ok) {
        store.setNotice(got.message);
        setRecoverable((cur) => cur?.filter((r) => r.id !== id) ?? null);
        return;
      }
      const ok = await openFromResult({ ok: true, fileId: got.fileId, name: got.name, size: got.data.length, data: got.data }, { unsaved: true, saveAsOnly: got.saveAsOnly });
      if (!ok) return;
      // The recovered document gets its own recovery copy first; only then is the old one removed, so there is never a moment without one.
      const doc = store.getSnapshot().documents.find((d) => d.fileId === got.fileId);
      if (doc) await autosave.flush(doc.id);
      await api.recoveryForget(id);
      setRecoverable((cur) => cur?.filter((r) => r.id !== id) ?? null);
    },
    [store, openFromResult, autosave],
  );

  const openRecentById = async (id: string): Promise<void> => {
    const api = window.paperwright;
    if (!api) return;
    const file = await api.openRecent(id);
    if (await openFromResult(file)) setDesktopModal(null);
    await refreshRecent();
  };
  const locateRecentById = async (id: string): Promise<void> => {
    const api = window.paperwright;
    if (!api) return;
    const picked = await api.locateRecent(id);
    if (!picked.canceled && picked.file && (await openFromResult(picked.file))) setDesktopModal(null);
    await refreshRecent();
  };
  const forgetRecentById = async (id: string | null): Promise<void> => {
    await window.paperwright?.forgetRecent(id);
    await refreshRecent();
  };

  /** The commands that are not in the page toolbar, and those that are; both are what the keyboard and the shortcut list know. */
  const appCommandsRef = useRef<Command[]>([]);
  const toolCommandsRef = useRef<Command[]>([]);
  const [toolsHost, setToolsHost] = useState<HTMLElement | null>(null);
  // Keyboard shortcuts. They call through a ref so the handler always sees the latest actions.
  const actionsRef = useRef<{
    open(): void;
    close(id: string): void;
    save(): void;
    saveAs(): void;
    undo(): void;
    redo(): void;
    deleteSelected(): void;
  } | null>(null);
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      const actions = actionsRef.current;
      if (!actions) return;
      if (modalOpenRef.current) return;
      const inThumbs = (event.target as HTMLElement | null)?.closest?.('.pw-thumbs') != null;
      if (event.key === 'Delete' && inThumbs && !event.ctrlKey && !event.metaKey && !event.altKey) {
        event.preventDefault();
        actions.deleteSelected();
        return;
      }
      const combo = comboOf(event);
      const id = combo === null ? null : commandFor(combo, prefsClient.getSnapshot().shortcuts);
      const command = id === null ? undefined : (appCommandsRef.current.find((c) => c.id === id) ?? toolCommandsRef.current.find((c) => c.id === id));
      if (!command) return;
      event.preventDefault();
      if (!command.disabled) command.run();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [store, prefsClient]);

  const registry = registryRef.current;
  const activeId = snapshot.activeId;
  const view = registry?.viewFor(activeId) ?? null;
  const viewerState = registry?.stateFor(activeId) ?? null;
  const activeDoc = snapshot.documents.find((d) => d.id === activeId) ?? null;
  const [labelRanges, setLabelRanges] = useState<PageLabelRange[]>([]);
  const labelBytes = activeDoc?.edit?.bytes ?? null;
  useEffect(() => {
    if (!labelBytes) {
      setLabelRanges([]);
      return undefined;
    }
    let live = true;
    defaultEditRunner()
      .listPageLabels(labelBytes)
      .then((found) => live && setLabelRanges(found), () => live && setLabelRanges([]));
    return () => {
      live = false;
    };
  }, [labelBytes]);
  const thumbLabels = useMemo(
    () => Array.from({ length: viewerState?.numPages ?? 0 }, (_, i) => currentPageLabel(labelRanges, i + 1)),
    [labelRanges, viewerState?.numPages],
  );
  useEffect(() => {
    view?.thumbnails.setPageLabels(thumbLabels);
  }, [view, thumbLabels]);
  const editState = activeDoc?.editState ?? null;
  // Go to the chosen match once its document is the active one and its view exists; keep it marked while pages are redrawn.
  useEffect(() => {
    const mark = searchMark.current;
    const host = pageParentRef.current;
    if (!mark || !host || mark.docId !== activeId || !view) return undefined;
    const opts = { matchCase: mark.matchCase, wholeWord: mark.wholeWord, regex: mark.regex };
    const apply = (): number => {
      if (searchMark.current !== mark) return 0; // a new search or Clear ended this mark
      let onTarget = 0;
      for (const el of Array.from(host.querySelectorAll<HTMLElement>('.pw-page[data-page]'))) {
        const n = Number(el.dataset.page);
        const count = highlightPage(host, n, mark.query, opts, n === mark.page ? mark.occurrence : null);
        if (n === mark.page) onTarget = count;
      }
      return onTarget;
    };
    if (!mark.navigated) {
      mark.navigated = true;
      view.viewer.goToPage(mark.page);
    }
    let scrolled = false;
    const timer = window.setInterval(() => {
      if (apply() > 0 && !scrolled) {
        scrolled = scrollToCurrent(host);
        if (scrolled) window.clearInterval(timer);
      }
    }, 120);
    const stop = window.setTimeout(() => window.clearInterval(timer), 8000);
    let pending = 0;
    const observer = new MutationObserver(() => {
      window.clearTimeout(pending);
      pending = window.setTimeout(apply, 80);
    });
    observer.observe(host, { childList: true, subtree: true });
    return () => {
      window.clearInterval(timer);
      window.clearTimeout(stop);
      window.clearTimeout(pending);
      observer.disconnect();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchTick, activeId, view]);
  const editable = editState?.editable === true;
  const selection = registry?.selectionFor(activeId) ?? [];
  const pageCount = editState?.pageCount ?? viewerState?.numPages ?? 0;
  const targetPages = (): number[] =>
    selection.length > 0 ? selection : viewerState ? [viewerState.currentPage] : [];
  const busy = (activeDoc?.saving ?? false) || (editState?.busy ?? false);

  // "Edit text" mode: a layer over the rendered pages that lists the page's text and applies changes to it.
  const textLayerRef = useRef<TextEditLayer | null>(null);
  const textCtx = useRef({ activeId, activeDoc });
  textCtx.current = { activeId, activeDoc };
  useEffect(() => {
    const host = pageParentRef.current;
    if (!host) return undefined;
    const layer = new TextEditLayer({
      host,
      list: async (pages, key) => {
        const bytes = textCtx.current.activeDoc?.edit?.bytes;
        if (!bytes) return [];
        return defaultEditRunner().listText(bytes, pages.map((p) => p - 1), key);
      },
      commit: (page, target, text, merge) => {
        const { activeId: id } = textCtx.current;
        if (!id) return;
        if (target.kind === 'block' && merge) {
          // Two paragraphs become one: the lines of both, the first paragraph's first, and the joined text.
          const [upper, lower] = merge.position === 'before' ? [merge.with, target.block] : [target.block, merge.with];
          const joined = merge.position === 'before' ? `${upper.text} ${text}` : `${text} ${lower.text}`;
          const lines = [...upper.lines, ...lower.lines].map((l) => ({ runs: l.runs, texts: l.texts }));
          void controller.edit(id, { kind: 'edit-block', page: page - 1, lines, text: joined, mergeAt: upper.lines.length }, () => undefined);
        } else if (target.kind === 'block') void controller.edit(id, { kind: 'edit-block', page: page - 1, lines: target.block.lines.map((l) => ({ runs: l.runs, texts: l.texts })), text }, () => undefined);
        else void controller.edit(id, { kind: 'edit-line', page: page - 1, runs: target.line.runs, expected: target.line.texts, text }, () => undefined);
      },
      format: (page, block, from, to, change, fontName) => {
        const { activeId: id } = textCtx.current;
        if (!id) return;
        const { installed, ...rest } = change;
        const op = { kind: 'format-block' as const, page: page - 1, lines: block.lines.map((l) => ({ runs: l.runs, texts: l.texts })), from, to, ...rest };
        if (installed !== undefined) {
          void familyFiles(installed).then((fontFiles) => {
            if (fontFiles) void controller.edit(id, { ...op, fontFiles }, () => undefined);
            else store.setNotice(`The typeface “${installed}” could not be read from this computer.`);
          });
        } else if (change.bold !== undefined || change.italic !== undefined) {
          // the document may hold only one version of the typeface: the others can come from this computer
          void (async () => {
            const own = fontName === null ? null : await familyOfFont(fontName);
            const variantFiles = own === null ? null : await familyFiles(own);
            void controller.edit(id, variantFiles ? { ...op, variantFiles } : op, () => undefined);
          })();
        } else void controller.edit(id, op, () => undefined);
      },
      fonts: async () => (await installedFonts()).map((f) => f.family),
      move: (page, target, dx, dy) => {
        const { activeId: id } = textCtx.current;
        const lines = (target.kind === 'block' ? target.block.lines : [target.line]).map((l) => ({ runs: l.runs, texts: l.texts }));
        if (id) void controller.edit(id, { kind: 'move-text', page: page - 1, lines, dx, dy }, () => undefined);
      },
      remove: (page, target) => {
        const { activeId: id } = textCtx.current;
        const lines = (target.kind === 'block' ? target.block.lines : [target.line]).map((l) => ({ runs: l.runs, texts: l.texts }));
        if (id) void controller.edit(id, { kind: 'delete-text', page: page - 1, lines }, () => undefined);
      },
      add: (page, x, y, text) => {
        const { activeId: id } = textCtx.current;
        if (!id) return;
        if (/\{(page|pages|roman|date|bates)\}/.test(text)) {
          store.setNotice('New text cannot contain {page}, {pages}, {roman}, {date} or {bates}: those are filled in by headers, footers and Bates numbers.');
          return;
        }
        // The click is where the line of text sits: its left edge at the click, its middle half a line above it.
        const spec: StampSpec = { text, font: 'Helvetica', bold: false, italic: false, size: 12, color: { r: 0, g: 0, b: 0 }, opacity: 1, anchor: 'top-left', marginX: Math.max(0, x), marginY: Math.max(0, y - 6), rotation: 0, layer: 'over', pageNumberStart: 1, date: '', batesPrefix: '', batesSuffix: '', batesStart: 1, batesDigits: 6, editable: true };
        void stampWithFonts([spec]).then((specs) => controller.edit(id, { kind: 'stamp', pages: [page - 1], specs }, () => undefined));
      },
      note: (message) => store.setNotice(message),
    });
    textLayerRef.current = layer;
    return () => {
      layer.destroy();
      textLayerRef.current = null;
    };
  }, [controller, store]);
  const [shapeStyle, setShapeStyle] = useState<ShapeStyle>({ line: '#d00000', fill: null, width: 2, opacity: 1 });
  const shapeStyleRef = useRef(shapeStyle);
  shapeStyleRef.current = shapeStyle;
  /** Text or an area waiting for the address or page it should open. */
  const [newLink, setNewLink] = useState<LinkArea[] | null>(null);
  const annotLayerRef = useRef<AnnotationLayer | null>(null);
  useEffect(() => {
    const host = pageParentRef.current;
    if (!host) return undefined;
    const layer = new AnnotationLayer({
      host,
      list: async (pages, key) => {
        const bytes = textCtx.current.activeDoc?.edit?.bytes;
        if (!bytes) return [];
        return defaultEditRunner().listText(bytes, pages.map((p) => p - 1), key);
      },
      style: (tool) => {
        if (!isShapeTool(tool)) return tool === 'link' ? { ...annotStyle.current, color: { r: 0, g: 0.33, b: 0.8 } } : annotStyle.current;
        const s = shapeStyleRef.current;
        return { color: colourOf(s.line), fill: s.fill === null ? null : colourOf(s.fill), width: s.width, opacity: s.opacity, author: '' };
      },
      stamp: () => stampArtRef.current,
      create: (page, spec) => {
        const { activeId: id } = textCtx.current;
        if (id) void controller.edit(id, { kind: 'annotate', page: page - 1, specs: [spec] }, () => undefined);
      },
      draw: (page, spec) => {
        const { activeId: id } = textCtx.current;
        if (id) void controller.edit(id, { kind: 'add-shapes', page: page - 1, specs: [spec] }, () => undefined);
      },
      link: (page, rects) => setNewLink([{ page, rects }]),
      mark: (page, rect, tool) => {
        if (tool === 'sign') {
          setSignBox({ page, rect });
          setModal({ kind: 'sign' });
          return;
        }
        if (tool === 'field') {
          if (!fieldTypeRef.current) return;
          setNewField({ page, rect, type: fieldTypeRef.current });
          const bytes = textCtx.current.activeDoc?.edit?.bytes;
          if (bytes) void defaultEditRunner().listFormFields(bytes).then(setFieldList, () => setFieldList([]));
          return;
        }
        const { activeId: id } = textCtx.current;
        const key = `${id}:${textCtx.current.activeDoc?.editState?.revision ?? 0}`;
        setMarks((m) => ({ key, list: [...(m.key === key ? m.list : []), { page, rect }] }));
      },
      note: (message) => store.setNotice(message),
    });
    annotLayerRef.current = layer;
    return () => {
      layer.destroy();
      annotLayerRef.current = null;
    };
  }, [controller, store]);
  const [passwordAsk, setPasswordAsk] = useState<{ name: string; wrong: boolean; resolve(value: string | null): void } | null>(null);
  useEffect(() => {
    setPasswordAsker((name, wrong) => new Promise<string | null>((resolve) => setPasswordAsk({ name, wrong, resolve })));
    return () => setPasswordAsker(null);
  }, []);
  const [certificateAsk, setCertificateAsk] = useState<{ name: string; problem: string | null; resolve(value: { data: Uint8Array; password: string } | null): void } | null>(null);
  useEffect(() => {
    setCertificateAsker((name, problem) => new Promise((resolve) => setCertificateAsk({ name, problem, resolve })));
    return () => setCertificateAsker(null);
  }, []);
  const copyRestricted = textCopyDenial(activeDoc?.access ?? null) !== null;
  useEffect(() => {
    if (!copyRestricted) return;
    const stop = (event: ClipboardEvent): void => {
      const target = event.target as Element | null;
      if (target?.closest?.('.pw-main') && !target.closest('input, textarea, [contenteditable="true"]')) event.preventDefault();
    };
    document.addEventListener('copy', stop);
    document.addEventListener('cut', stop);
    return () => {
      document.removeEventListener('copy', stop);
      document.removeEventListener('cut', stop);
    };
  }, [copyRestricted]);
  const [fillForm, setFillForm] = useState(false);
  const [fieldType, setFieldType] = useState<NewFieldType | null>(null);
  const fieldTypeRef = useRef<NewFieldType | null>(null);
  fieldTypeRef.current = fieldType;
  const [signBox, setSignBox] = useState<{ page: number; rect: { x: number; y: number; width: number; height: number } } | null>(null);
  const [trustedList, setTrustedList] = useState<TrustedInfo[]>([]);
  const [newField, setNewField] = useState<{ page: number; rect: { x: number; y: number; width: number; height: number }; type: NewFieldType } | null>(null);
  const [fieldList, setFieldList] = useState<FormFieldInfo[] | null>(null);
  const formLayerRef = useRef<FormLayer | null>(null);
  useEffect(() => {
    const host = pageParentRef.current;
    if (!host) return undefined;
    const layer = new FormLayer({
      host,
      list: async () => {
        const bytes = textCtx.current.activeDoc?.edit?.bytes;
        return bytes ? defaultEditRunner().listFormFields(bytes) : [];
      },
      commit: (name, value) => {
        const { activeId: id } = textCtx.current;
        if (id) void controller.edit(id, { kind: 'fill-form', values: { [name]: value } }, () => undefined);
      },
    });
    formLayerRef.current = layer;
    return () => {
      layer.destroy();
      formLayerRef.current = null;
    };
  }, [controller, store]);
  const objectLayerRef = useRef<ObjectEditLayer | null>(null);
  useEffect(() => {
    const host = pageParentRef.current;
    if (!host) return undefined;
    const layer = new ObjectEditLayer({
      host,
      list: async (pages, key) => {
        const bytes = textCtx.current.activeDoc?.edit?.bytes;
        if (!bytes) return [];
        return defaultEditRunner().listObjects(bytes, pages.map((p) => p - 1), key);
      },
      commit: (page, object, command) => {
        const { activeId: id } = textCtx.current;
        if (id) void controller.edit(id, { kind: 'object', page: page - 1, object: object.id, objectKind: object.kind, action: command }, () => undefined);
      },
      note: (message) => store.setNotice(message),
      cropPicture: (page, object) => setModal({ kind: 'crop-picture', page, object }),
    });
    objectLayerRef.current = layer;
    return () => {
      layer.destroy();
      objectLayerRef.current = null;
    };
  }, [controller, store]);
  const pickLayerRef = useRef<WatermarkPickLayer | null>(null);
  useEffect(() => {
    const host = pageParentRef.current;
    if (!host) return undefined;
    const layer = new WatermarkPickLayer({
      host,
      list: async (pages, key) => {
        const bytes = textCtx.current.activeDoc?.edit?.bytes;
        if (!bytes) return [];
        return defaultEditRunner().listMarks(bytes, pages.map((p) => p - 1), key);
      },
      onSelection: (selection) => {
        setPickSel(selection);
        setPickScope('selected');
        setPickReach('instance');
        setPickPreview(false);
      },
    });
    pickLayerRef.current = layer;
    return () => {
      layer.destroy();
      pickLayerRef.current = null;
    };
  }, [controller, store]);
  useEffect(() => {
    const host = pageParentRef.current;
    if (!host) return undefined;
    const layer = new MeasureLayer({
      host,
      pageSize: async (page) => {
        const doc = store.get(store.getSnapshot().activeId ?? '');
        if (!doc) return null;
        const geometry = await doc.session.getPageGeometry(page);
        const proxy = await doc.session.getPage(page);
        return { width: geometry.size.width, height: geometry.size.height, userUnit: (proxy as unknown as { userUnit?: number }).userUnit ?? 1 };
      },
      scale: () => {
        const c = measureCtx.current.cfg;
        return { scale: c.scale ?? { unit: c.unit, unitsPerPoint: 0, paper: true }, decimals: c.decimals };
      },
      commit: (page, kind: MeasureKind, points) => {
        const id = store.getSnapshot().activeId;
        if (!id) return;
        const c = measureCtx.current.cfg;
        setMeasureNote(null);
        void controller.edit(id, { kind: 'measure', page: page - 1, specs: [{ kind, points, scale: c.scale ?? { unit: c.unit, unitsPerPoint: 0, paper: true }, decimals: c.decimals, color: { r: 1, g: 0, b: 0 }, author: annotStyle.current.author }] }, () => undefined).then((ok) => {
          if (!ok) setMeasureNote('That measurement could not be added. ' + (store.getSnapshot().notice ?? ''));
        });
      },
      calibrate: (_page, [a, b]) => {
        setMeasureNote(null);
        setMeasureCal(Math.hypot(b.x - a.x, b.y - a.y));
      },
      note: (message) => setMeasureNote(message),
    });
    measureLayerRef.current = layer;
    return () => {
      layer.destroy();
      measureLayerRef.current = null;
    };
  }, [controller, store]);
  const renderedKey = (viewerState?.renderedPages ?? []).join(',');
  useEffect(() => {
    annotLayerRef.current?.sync({
      tool: editable && activeId !== null ? annotTool : null,
      key: `${activeId}:${editState?.revision ?? 0}`,
      pages: viewerState?.renderedPages ?? [],
      rotated: (viewerState?.rotation ?? 0) !== 0,
      busy,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [annotTool, editable, activeId, editState?.revision, renderedKey, viewerState?.rotation, busy]);
  const marksKey = `${activeId}:${editState?.revision ?? 0}`;
  const currentMarks = marks.key === marksKey ? marks.list : [];
  useEffect(() => {
    annotLayerRef.current?.setMarks(currentMarks);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [marks, marksKey, renderedKey, annotTool]);
  useEffect(() => {
    formLayerRef.current?.sync({
      enabled: fillForm && editable && activeId !== null,
      key: `${activeId}:${editState?.revision ?? 0}`,
      pages: viewerState?.renderedPages ?? [],
      rotated: (viewerState?.rotation ?? 0) !== 0,
      busy,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fillForm, editable, activeId, editState?.revision, renderedKey, viewerState?.rotation, busy]);
  useEffect(() => {
    objectLayerRef.current?.sync({
      enabled: editObjects && editable && activeId !== null,
      key: `${activeId}:${editState?.revision ?? 0}`,
      pages: viewerState?.renderedPages ?? [],
      rotated: (viewerState?.rotation ?? 0) !== 0,
      busy,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editObjects, editable, activeId, editState?.revision, renderedKey, viewerState?.rotation, busy]);
  useEffect(() => {
    pickLayerRef.current?.sync({
      enabled: pickMode && editable && activeId !== null,
      key: `${activeId}:${editState?.revision ?? 0}`,
      pages: viewerState?.renderedPages ?? [],
      rotated: (viewerState?.rotation ?? 0) !== 0,
      busy,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pickMode, editable, activeId, editState?.revision, renderedKey, viewerState?.rotation, busy]);
  useEffect(() => {
    measureLayerRef.current?.sync({
      tool: measureTool !== null && editable && activeId !== null ? measureTool : null,
      key: `${activeId}:${editState?.revision ?? 0}`,
      pages: viewerState?.renderedPages ?? [],
      rotated: (viewerState?.rotation ?? 0) !== 0,
      busy,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [measureTool, editable, activeId, editState?.revision, renderedKey, viewerState?.rotation, busy]);
  // measuring and the other pointer modes exclude each other
  useEffect(() => {
    if (editText || editObjects || annotTool !== null || fillForm || pickMode) setMeasureTool(null);
  }, [editText, editObjects, annotTool, fillForm, pickMode]);
  useEffect(() => {
    if (measureTool === null) {
      setMeasureCal(null);
      setMeasureNote(null);
    } else {
      setAnnotTool(null);
      setPickMode(false);
    }
  }, [measureTool]);
  // another editing mode switches the watermark selection off
  useEffect(() => {
    if (editText || editObjects || annotTool !== null || fillForm) setPickMode(false);
  }, [editText, editObjects, annotTool, fillForm]);
  useEffect(() => {
    if (!pickMode) setPickSel(null);
  }, [pickMode]);
  // how many things match the selection, on the page and in the document (worked out after the click, never before)
  const pickKey = pickSel ? `${activeId}:${editState?.revision ?? 0}:${pickSel.page}:${pickSel.marks.map((m) => m.id).join(',')}` : '';
  useEffect(() => {
    setPickMatches(null);
    const bytes = activeDoc?.edit?.bytes;
    if (!pickSel || !bytes) return;
    let live = true;
    defaultEditRunner()
      .countMarkMatches(bytes, `${activeId}:${editState?.revision ?? 0}`, pickSel.page - 1, pickSel.marks.map((m) => m.id))
      .then((m) => live && setPickMatches(m))
      .catch(() => undefined);
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pickKey]);
  // The removal is worked out for real (on a copy; the document is not changed) to know whether it can be done, and, only when
  // the reader asks for a preview, the resulting page is drawn in the panel, apart from the page: the page itself keeps showing
  // the document as it is, with the selection outlined.
  useEffect(() => {
    setPickProblem(null);
    const bytes = activeDoc?.edit?.bytes;
    if (!pickSel || !bytes || pickSel.marks.some((m) => !m.removable)) return;
    let live = true;
    const page = pickSel.page;
    const op = { kind: 'remove-objects' as const, page: page - 1, ids: pickSel.marks.map((m) => m.id), scope: pickScope, forms: pickReach };
    defaultEditRunner()
      .apply(bytes, op)
      .then((result) => {
        if (!live) return;
        const canvas = pickCanvasRef.current;
        if (pickPreview && canvas) void controller.renderPreview(result.bytes, page - 1, canvas, Math.round(320 * (window.devicePixelRatio || 1)));
      })
      .catch((e: unknown) => {
        if (!live) return;
        setPickProblem(e instanceof Error ? e.message : 'This cannot be removed.');
      });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pickKey, pickScope, pickReach, pickPreview]);
  useEffect(() => {
    if (!pickMode) return undefined;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && !modalOpenRef.current) pickLayerRef.current?.clearSelection();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [pickMode]);
  useEffect(() => {
    textLayerRef.current?.sync({
      enabled: editText && editable && activeId !== null,
      key: `${activeId}:${editState?.revision ?? 0}`,
      pages: viewerState?.renderedPages ?? [],
      rotated: (viewerState?.rotation ?? 0) !== 0,
      busy,
      adding: addText,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editText, addText, editable, activeId, editState?.revision, renderedKey, viewerState?.rotation, busy]);

  // No page to show: the viewer keeps the reader where they are when the edit appears, on the same page (mapped through
  // the edit) and at the same place on it. A page number captured when the edit started would be stale by then if the
  // reader moved on meanwhile (Windows acceptance: measuring on page 1 and going straight to page 2 was undone).
  const stayPut = (): undefined => undefined;
  const runEdit = (op: Parameters<DocumentController['edit']>[1], page?: (r: { pageMap: number[]; pageCount: number }) => number): void => {
    if (!activeId) return;
    void controller.edit(activeId, op, (r) => (page ? page(r) : undefined));
  };
  useEffect(() => {
    if ((modal?.kind !== 'links' && modal?.kind !== 'add-picture') || !activeDoc) {
      setLinksPageSize(null);
      return;
    }
    let live = true;
    void activeDoc.session.getPageGeometry(viewerState?.currentPage ?? 1).then(
      (g) => live && setLinksPageSize({ width: g.size.width, height: g.size.height }),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [modal?.kind]); // eslint-disable-line react-hooks/exhaustive-deps
  const afterLast = (pages: number[]): number => (pages.length > 0 ? Math.max(...pages) : pageCount); // 0-based insertion index = last selected page number (1-based)
  const doDelete = (): void => {
    const pages = targetPages();
    if (pages.length === 0) return;
    if (pages.length >= pageCount) {
      store.setNotice('A PDF must keep at least one page. Close the document instead.');
      return;
    }
    registry?.viewFor(activeId)?.thumbnails.setSelection([]);
    runEdit({ kind: 'delete', pages: pages.map((p) => p - 1) }, (r) => Math.min(Math.max(1, pages[0] as number), r.pageCount));
  };
  const doMove = (direction: 'up' | 'down'): void => {
    const pages = targetPages().map((p) => p - 1);
    if (pages.length === 0) return;
    const first = Math.min(...pages);
    const last = Math.max(...pages);
    if (direction === 'up' && first === 0) return;
    if (direction === 'down' && last >= pageCount - 1) return;
    const before = direction === 'up' ? first - 1 : last + 2;
    runEdit({ kind: 'move', pages, before }, (r) => {
      const at = r.pageMap.indexOf(pages[0] as number);
      return at >= 0 ? at + 1 : 1;
    });
    registry?.viewFor(activeId)?.thumbnails.setSelection([]);
  };
  const doSave = (): void => {
    if (activeId) void controller.save(activeId);
  };
  const doSaveAs = (): void => {
    if (activeId) void controller.saveAs(activeId);
  };
  const requestClose = (id: string): void => {
    const doc = store.get(id);
    // A change that is still being made counts as unsaved: closing now would silently throw it away.
    if (doc?.editState?.dirty || doc?.editState?.busy) setModal({ kind: 'close', id });
    else void closeNow(id);
  };
  const closeNow = async (id: string): Promise<void> => {
    await controller.release(id);
    await store.close(id);
  };
  actionsRef.current = {
    open: () => void handleOpen(),
    close: requestClose,
    save: doSave,
    saveAs: doSaveAs,
    undo: () => activeId && void controller.undo(activeId),
    redo: () => activeId && void controller.redo(activeId),
    deleteSelected: doDelete,
  };
  if (registry) {
    registry.onMovePages = (id, pages, before) => {
      const zero = pages.map((p) => p - 1);
      void controller.edit(id, { kind: 'move', pages: zero, before }, (r) => {
        const at = r.pageMap.indexOf(zero[0] as number);
        return at >= 0 ? at + 1 : 1;
      });
      registry.viewFor(id)?.thumbnails.setSelection([]);
    };
    registry.onCopyPages = (fromId, pages, id, before) => void controller.copyPagesBetween(fromId, pages.map((p) => p - 1), id, before);
  }
  const app = (id: string, label: string, group: string, run: () => void, disabled = false): Command => ({ id, label, group, hint: '', disabled, pressed: null, run });
  appCommandsRef.current = [
    app('open', 'Open', 'File', () => actionsRef.current?.open()),
    app('save', 'Save', 'File', () => actionsRef.current?.save()),
    app('save-as', 'Save As…', 'File', () => actionsRef.current?.saveAs()),
    app('print', 'Print…', 'File', () => setModal({ kind: 'print' }), !view),
    app('close', 'Close document', 'File', () => activeId && actionsRef.current?.close(activeId), !activeId),
    app('undo', 'Undo', 'Edit content', () => actionsRef.current?.undo()),
    app('redo', 'Redo', 'Edit content', () => actionsRef.current?.redo()),
    app('find', 'Find', 'View', () => {
      setShowThumbs(true);
      setSidebarTab('search');
      requestAnimationFrame(() => {
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      });
    }),
    app('previous-page', 'Previous page', 'View', () => view?.viewer.previousPage(), !view),
    app('next-page', 'Next page', 'View', () => view?.viewer.nextPage(), !view),
    app('zoom-in', 'Zoom in', 'View', () => view?.viewer.zoomIn(), !view),
    app('zoom-out', 'Zoom out', 'View', () => view?.viewer.zoomOut(), !view),
    app('fit-width', 'Fit width', 'View', () => view?.viewer.fitWidth(), !view),
    app('fit-page', 'Fit page', 'View', () => view?.viewer.fitPage(), !view),
    app('view-clockwise', 'Turn the view clockwise', 'View', () => view?.viewer.rotate('cw'), !view),
    app('view-counter-clockwise', 'Turn the view counter-clockwise', 'View', () => view?.viewer.rotate('ccw'), !view),
    app('thumbnails', 'Show or hide the side panel', 'View', () => setShowThumbs((v) => !v)),
    app('tools', 'Show or hide the tools panel', 'View', () => void prefsClient.set({ toolsPanel: !prefs.toolsPanel })),
    app('preferences', 'Preferences…', 'View', () => setDesktopModal('prefs')),
    app('shortcuts', 'Keyboard shortcuts…', 'View', () => setDesktopModal('shortcuts')),
  ];
  const readOnlyReason = activeDoc && !editable ? (editState?.refusals[0]?.reason ?? 'This document cannot be edited.') : null;
  const selectionLabel = !activeDoc
    ? ''
    : selection.length > 1
      ? `${selection.length} pages selected`
      : `Page ${(selection[0] ?? viewerState?.currentPage ?? 1)}`;

  return (
    <div
      className="pw-app"
      onDragOver={(event) => {
        if (hasFiles(event)) {
          event.preventDefault();
          setDragging(true);
        }
      }}
      onDragLeave={(event) => {
        if (event.currentTarget === event.target) setDragging(false);
      }}
      onDrop={(event) => void handleDrop(event)}
    >
      <Toolbar
        hasDocument={view !== null}
        pageLabel={currentPageLabel(labelRanges, viewerState?.currentPage ?? 1)}
        state={viewerState}
        showThumbs={showThumbs}
        showInfo={showInfo}
        onOpen={() => void handleOpen()}
        onZoomIn={() => view?.viewer.zoomIn()}
        onZoomOut={() => view?.viewer.zoomOut()}
        onFitWidth={() => view?.viewer.fitWidth()}
        onFitPage={() => view?.viewer.fitPage()}
        onRotate={(direction) => view?.viewer.rotate(direction)}
        onPrevious={() => view?.viewer.previousPage()}
        onNext={() => view?.viewer.nextPage()}
        onGoTo={(page) => view?.viewer.goToPage(page)}
        onToggleThumbs={() => setShowThumbs((v) => !v)}
        onToggleInfo={() => setShowInfo((v) => !v)}
        onRecent={() => {
          void refreshRecent();
          setDesktopModal('recent');
        }}
        onPrint={() => setModal({ kind: 'print' })}
        onPreferences={() => setDesktopModal('prefs')}
        showTools={prefs.toolsPanel}
        onToggleTools={() => void prefsClient.set({ toolsPanel: !prefs.toolsPanel })}
        shortcuts={prefs.shortcuts}
        recoveryStatus={describeRecovery(recoveryState, editState?.dirty ?? false)}
      />
      <PageToolbar
        shortcuts={prefs.shortcuts}
        commandsRef={toolCommandsRef}
        toolsHost={toolsHost}
        onCloseTools={() => void prefsClient.set({ toolsPanel: false })}
        enabled={editable}
        readOnlyReason={readOnlyReason}
        hasSelection={selection.length > 0 || viewerState !== null}
        selectionLabel={selectionLabel}
        canUndo={editState?.canUndo ?? false}
        canRedo={editState?.canRedo ?? false}
        undoLabel={editState?.undoLabel ?? null}
        redoLabel={editState?.redoLabel ?? null}
        dirty={editState?.dirty ?? false}
        busy={busy}
        keepBackup={keepBackup}
        onKeepBackup={setKeepBackup}
        onUndo={() => activeId && void controller.undo(activeId)}
        onRedo={() => activeId && void controller.redo(activeId)}
        onSave={doSave}
        onSaveAs={doSaveAs}
        onRotate={(degrees) => {
          const pages = targetPages();
          if (pages.length > 0) runEdit({ kind: 'rotate', pages: pages.map((p) => p - 1), degrees });
        }}
        onDelete={doDelete}
        onDuplicate={() => {
          const pages = targetPages();
          if (pages.length > 0) runEdit({ kind: 'duplicate', pages: pages.map((p) => p - 1) });
        }}
        onInsertBlank={() => runEdit({ kind: 'insert-blank', at: afterLast(targetPages()), count: 1 }, (r) => Math.min(afterLast(targetPages()) + 1, r.pageCount))}
        onInsertFromFile={() => {
          if (!activeId) return;
          const at = afterLast(targetPages());
          void controller.insertFromFile(activeId, at, () => Math.min(at + 1, pageCount));
        }}
        onReplacePages={() => setModal({ kind: 'replace-pages' })}
        onExtract={() => setModal({ kind: 'extract' })}
        onMove={doMove}
        onMerge={() => setModal({ kind: 'merge' })}
        onSplit={() => setModal({ kind: 'split' })}
        onCrop={() => setModal({ kind: 'crop' })}
        onLinks={() => setModal({ kind: 'links' })}
        onAddPicture={() => setModal({ kind: 'add-picture' })}
        onBackground={() => setModal({ kind: 'background' })}
        onPageLabels={() => setModal({ kind: 'page-labels' })}
        onDestinations={() => setModal({ kind: 'destinations' })}
        onResize={() => setModal({ kind: 'resize' })}
        onHeaderFooter={() => setModal({ kind: 'header-footer' })}
        onPageNumbers={() => setModal({ kind: 'page-numbers' })}
        onWatermark={() => setModal({ kind: 'watermark' })}
        measuring={measureTool !== null}
        onMeasure={() => setMeasureTool((t) => (t === null ? 'distance' : null))}
        removingWatermark={pickMode}
        onRemoveWatermark={() => {
          if (pickMode) {
            setPickMode(false);
            return;
          }
          setEditText(false);
          setAddText(false);
          setEditObjects(false);
          setAnnotTool(null);
          setFillForm(false);
          setPickMode(true);
        }}
        onReplaceText={() => setModal({ kind: 'replace-text' })}
        editingText={editText}
        addingText={addText && editText}
        onToggleAddText={() => setAddText((v) => !v)}
        onToggleEditText={() => {
          setAnnotTool(null);
          setAddText(false);
          setEditText((v) => !v);
          setEditObjects(false);
        }}
        commentBar={commentBar}
        onToggleCommentBar={() => {
          if (commentBar) setAnnotTool(null);
          setCommentBar((v) => !v);
        }}
        annotTool={annotTool}
        fieldType={annotTool === 'field' ? fieldType : null}
        onFieldType={(type) => {
          setFieldType(type);
          setAnnotTool(type ? 'field' : null);
          if (type) {
            setCommentBar(true);
            setEditText(false);
            setAddText(false);
            setEditObjects(false);
          }
        }}
        onFields={() => {
          setFieldList(null);
          setModal({ kind: 'fields' });
          const bytes = activeDoc?.edit?.bytes;
          if (bytes) void defaultEditRunner().listFormFields(bytes).then(setFieldList, () => setFieldList([]));
        }}
        onFormData={() => setModal({ kind: 'form-data' })}
        protectedWithPassword={Boolean(activeDoc?.savesProtected)}
        protectionLocked={protectionDenial(activeDoc?.access ?? null)}
        signLocked={activeDoc?.savesProtected ? 'This document is password protected: a signature has to cover the encrypted file itself. Remove the password protection, sign, and protect the signed file separately.' : null}
        hasDocument={activeDoc !== null}
        signatureCount={(activeDoc?.signatures ?? []).filter((x) => x.verdict !== 'unsigned').length}
        onSignInvisible={() => {
          setSignBox(null);
          setModal({ kind: 'sign' });
        }}
        onSignatures={() => {
          void describeTrusted().then(setTrustedList);
          setModal({ kind: 'signatures' });
        }}
        onProtect={() => setModal({ kind: 'protect' })}
        onUnprotect={() =>
          activeId &&
          void controller.confirm('Remove the password protection? The document will be saved without any password, and anyone who gets the file can open and change it.', 'Remove password').then((ok) => ok && controller.unprotect(activeId, () => viewerState?.currentPage ?? 1))
        }
        fillingForm={fillForm}
        onToggleFillForm={() => setFillForm((v) => !v)}
        onFlattenForm={() => runEdit({ kind: 'flatten-form' })}
        redactionCount={currentMarks.length}
        onMarkSearch={() => setModal({ kind: 'mark-text' })}
        onApplyRedactions={() => {
          const byPage = new Map<number, Array<RedactionMark['rect']>>();
          for (const m of currentMarks) byPage.set(m.page - 1, [...(byPage.get(m.page - 1) ?? []), m.rect]);
          runEdit({ kind: 'redact', areas: [...byPage].map(([page, rects]) => ({ page, rects })) });
        }}
        onClearRedactions={() => setMarks({ key: marksKey, list: [] })}
        onHiddenData={() => {
          setHidden(null);
          setModal({ kind: 'hidden-data' });
          const bytes = activeDoc?.edit?.bytes;
          if (bytes) void defaultEditRunner().inspectHidden(bytes).then(setHidden, () => setHidden([]));
        }}
        onOptimize={() => setModal({ kind: 'optimize' })}
        onAccessibility={() => setModal({ kind: 'accessibility' })}
        onPreflight={() => setModal({ kind: 'preflight' })}
        onPdfa={() => setModal({ kind: 'pdfa' })}
        onColour={() => setModal({ kind: 'colour' })}
        onTransparency={() => setModal({ kind: 'transparency' })}
        onAttachments={() => setModal({ kind: 'attachments' })}
        onConvert={() => setModal({ kind: 'convert' })}
        onCompare={() => setModal({ kind: 'compare' })}
        onOcr={() => {
          setOcrTags(false);
          setModal({ kind: 'ocr' });
          const bytes = activeDoc?.edit?.bytes;
          if (bytes) void defaultEditRunner().analyze(bytes).then((a) => setOcrTags(a.isTagged), () => undefined);
        }}
        onBatch={() => setModal({ kind: 'batch' })}
        stampChoice={stampChoice}
        stampArmed={stampArmed}
        onStampChoice={(choice) => {
          setStampChoice(choice);
          stampRequest.current++;
          setStampArmed('');
          const arm = (art: StampArt, colour: string): void => {
            stampArtRef.current = art;
            setStampArmed(art.name);
            setAnnotTool('stamp');
            setCommentBar(true);
            setEditText(false);
            setAddText(false);
            setEditObjects(false);
            setFieldType(null);
            if (!colorTouched.current) setAnnotColor(colour);
          };
          if (choice === '') {
            stampArtRef.current = null;
            setAnnotTool((t) => (t === 'stamp' ? null : t));
          } else if (choice === 'custom') setModal({ kind: 'stamp-custom' });
          else if (choice === 'picture') pictureInput.current?.click();
          else arm({ name: choice }, ['Approved', 'Completed', 'Final'].includes(choice) ? 'Green' : 'Red');
        }}
        onShapes={() => {
          setEditText(false);
          setAddText(false);
          setEditObjects(false);
          setFillForm(false);
          setFieldType(null);
          setAnnotTool((t) => (isShapeTool(t) ? null : 'shape-square'));
        }}
        onAddLink={() => {
          const selected = (viewerState?.rotation ?? 0) === 0 ? selectedTextAreas(pageParentRef.current) : [];
          setAnnotTool((t) => (selected.length > 0 || t === 'link' ? null : 'link'));
          setEditText(false);
          setAddText(false);
          setEditObjects(false);
          setFillForm(false);
          setFieldType(null);
          if (selected.length > 0 && activeDoc)
            void Promise.all(
              selected.map(async ({ page, rects }) => {
                const { width, height } = (await activeDoc.session.getPageGeometry(page)).size;
                return { page, rects: rects.map((r) => ({ x: r.x * width, y: r.y * height, width: r.width * width, height: r.height * height })) };
              }),
            ).then(setNewLink, () => undefined);
        }}
        onAnnotTool={(tool) => {
          if (tool !== 'stamp') {
            setStampChoice('');
            stampRequest.current++;
            setStampArmed('');
          }
          setAnnotTool(tool);
          if (tool !== 'field') setFieldType(null);
          if (tool) {
            setCommentBar(true);
            setEditText(false);
            setAddText(false);
            setEditObjects(false);
            // Highlighters are yellow, everything else red, until the reader picks a colour.
            if (!colorTouched.current) setAnnotColor(tool === 'highlight' ? 'Yellow' : 'Red');
          }
        }}
        annotColor={annotColor}
        onAnnotColor={(name) => {
          colorTouched.current = true;
          setAnnotColor(name);
        }}
        annotOpacity={annotOpacity}
        onAnnotOpacity={setAnnotOpacity}
        onShowComments={() => {
          setShowThumbs(true);
          setSidebarTab('comments');
        }}
        onFlattenComments={() => runEdit({ kind: 'flatten-annotations' })}
        editingObjects={editObjects}
        onToggleEditObjects={() => {
          setEditObjects((v) => !v);
          setEditText(false);
          setAnnotTool(null);
        }}
      />
      {readOnlyReason && (
        <div className="pw-notice pw-readonly" role="status" data-testid="read-only-banner">
          <span>Read-only: {readOnlyReason}</span>
        </div>
      )}
      <TabBar
        documents={snapshot.documents}
        activeId={activeId}
        onSelect={(id) => store.activate(id)}
        onClose={requestClose}
      />
      {snapshot.notice && (
        <div className="pw-notice" role="alert">
          <pre>{snapshot.notice}</pre>
          <button type="button" onClick={() => store.setNotice(null)} aria-label="Dismiss message">
            ×
          </button>
        </div>
      )}
      {isShapeTool(annotTool) && activeId && <ShapesPanel tool={annotTool} onTool={setAnnotTool} style={shapeStyle} onStyle={setShapeStyle} onDone={() => setAnnotTool(null)} />}
      {newLink && activeId && (
        <AddLinkDialog
          pageCount={pageCount}
          onCancel={() => setNewLink(null)}
          onConfirm={(target) => {
            const areas = newLink;
            setNewLink(null);
            document.getSelection()?.removeAllRanges();
            void (async () => {
              for (const a of areas) if (!(await controller.edit(activeId, { kind: 'add-link', page: a.page - 1, rects: a.rects, target }, () => undefined))) return;
            })();
          }}
        />
      )}
      {measureTool !== null && activeId && (
        <MeasurePanel
          tool={measureTool}
          onTool={(t) => {
            setMeasureCal(null);
            setMeasureNote(null);
            measureLayerRef.current?.cancel();
            setMeasureTool(t);
          }}
          config={measureCfg}
          onConfig={setMeasureCfg}
          calibration={measureCal}
          onCalibrated={() => {
            setMeasureCal(null);
            setMeasureTool('distance');
          }}
          list={async () => {
            const bytes = store.get(activeId)?.edit?.bytes;
            if (!bytes) return [];
            return defaultEditRunner().listMeasurements(bytes);
          }}
          documentKey={`${activeId}:${editState?.revision ?? 0}`}
          busy={busy}
          note={measureNote}
          onGoTo={(page) => view?.viewer.goToPage(page)}
          onDelete={(m) => runEdit({ kind: 'delete-annotation', page: m.page, ids: [m.id] })}
          onExport={(rows) => {
            const api = window.paperwright;
            if (!api) return;
            void api.exportFile(new TextEncoder().encode(measurementsCsv(rows)), 'measurements.csv').then((r) => {
              if (r.ok) setMeasureNote(`Saved ${r.names.join(', ')}.`);
              else if (!r.canceled) setMeasureNote(r.message || 'The list could not be saved.');
            });
          }}
          onDone={() => {
            measureLayerRef.current?.cancel();
            setMeasureTool(null);
          }}
        />
      )}
      {pickMode && activeId && (
        <WatermarkPickPanel
          selection={pickSel}
          matches={pickMatches}
          scope={pickScope}
          onScope={setPickScope}
          reach={pickReach}
          onReach={setPickReach}
          preview={pickPreview}
          previewRef={pickCanvasRef}
          onPreview={setPickPreview}
          problem={pickProblem}
          rotated={(viewerState?.rotation ?? 0) !== 0}
          busy={busy}
          onClear={() => pickLayerRef.current?.clearSelection()}
          onDone={() => setPickMode(false)}
          onFindAutomatically={() => {
            setWatermarks(null);
            setModal({ kind: 'remove-watermark' });
            const bytes = activeDoc?.edit?.bytes;
            if (bytes) void defaultEditRunner().findWatermarks(bytes).then(setWatermarks, () => setWatermarks({ candidates: [], notes: ['The document could not be searched.'] }));
          }}
          onRemove={() => {
            if (!pickSel) return;
            const page = pickSel.page;
            runEdit({ kind: 'remove-objects', page: page - 1, ids: pickSel.marks.map((m) => m.id), scope: pickScope, forms: pickReach });
          }}
        />
      )}
      <div className="pw-body">
        <aside className={`pw-sidebar${sidebarTab !== 'pages' ? ' pw-sidebar-wide' : ''}`} hidden={!showThumbs || snapshot.documents.length === 0} style={{ width: panelWidth }}>
          <div className="pw-sidebar-tabs" role="group" aria-label="Sidebar view">
            <button type="button" aria-pressed={sidebarTab === 'pages'} onClick={() => setSidebarTab('pages')}>
              Pages
            </button>
            <button type="button" aria-pressed={sidebarTab === 'bookmarks'} onClick={() => setSidebarTab('bookmarks')}>
              Bookmarks
            </button>
            <button type="button" aria-pressed={sidebarTab === 'comments'} onClick={() => setSidebarTab('comments')}>
              Comments
            </button>
            <button type="button" data-testid="sidebar-search-tab" aria-pressed={sidebarTab === 'search'} onClick={() => setSidebarTab('search')}>
              Search
            </button>
          </div>
          <div ref={thumbParentRef} className="pw-thumb-parent" hidden={sidebarTab !== 'pages'} />
          <SearchPanel
            hidden={sidebarTab !== 'search'}
            inputRef={searchInputRef}
            sources={{
              sources: () => [],
              extras: searchFiles.filter((f) => !snapshot.documents.some((d) => d.fileId === f.fileId)).map((f) => ({ key: f.key, name: f.name, size: f.data.length })),
            }}
            run={async (request, signal, onDocument) => {
              const open: SearchSource[] = store.getSnapshot().documents.map((d) => ({
                id: d.id,
                name: d.name,
                pageCount: d.session.numPages,
                getPageText: (p: number) => d.session.getText(p),
                hideText: textCopyDenial(d.access ?? null) !== null,
                facts: async () => factsOf(await d.session.getInfo()),
                annotationPages: (types: string[]) => annotationPagesOf(d.edit?.bytes ?? null, types),
              }));
              const engine = getBrowserPdfEngine();
              const files: SearchSource[] = searchFiles
                .filter((f) => !store.getSnapshot().documents.some((d) => d.fileId === f.fileId))
                .map((f) => {
                  let session: Awaited<ReturnType<typeof engine.open>> | null = null;
                  return {
                    id: f.key,
                    name: f.name,
                    pageCount: 0,
                    getPageText: async (p: number) => {
                      if (!session) throw new Error('not opened');
                      return session.getText(p);
                    },
                    // the page count is only known after opening, so the source is opened by `prepare` below
                    prepare: async () => {
                      if (await isEncrypted(f.data)) throw new Error('This file is encrypted. Open it (the password is asked for and its permissions are applied), then it is searched with the open documents.');
                      session = await engine.open(f.data);
                      return session.numPages;
                    },
                    facts: async () => {
                      if (!session) throw new Error('not opened');
                      return factsOf(await session.getInfo());
                    },
                    annotationPages: (types: string[]) => annotationPagesOf(f.data, types),
                    close: async () => {
                      await session?.destroy();
                      session = null;
                    },
                  } as SearchSource & { prepare(): Promise<number> };
                });
              const api = window.paperwright;
              const isOpen = (fileId: string): boolean => store.getSnapshot().documents.some((d) => d.fileId === fileId) || searchFiles.some((f) => f.fileId === fileId);
              const indexed = request.indexed && api ? await indexSources(api, engine, isOpen, factsOf, annotationPagesOf) : [];
              return searchSources([...open, ...files, ...indexed], request.query, { matchCase: request.matchCase, wholeWord: request.wholeWord, regex: request.regex, ...(request.filters ? { filters: request.filters } : {}), signal, onDocument });
            }}
            index={{
              status: async () => (await window.paperwright?.searchIndex('status', null)) ?? null,
              addFolder: async () => (await window.paperwright?.searchIndex('add-folder', null)) ?? null,
              removeFolder: async (id) => (await window.paperwright?.searchIndex('remove-folder', id)) ?? null,
              update: async (signal, onProgress) => (window.paperwright ? updateIndex(window.paperwright, getBrowserPdfEngine(), signal, onProgress) : []),
            }}
            addFiles={async () => {
              const api = window.paperwright;
              if (!api) throw new Error('Files can only be added in the desktop app.');
              const got = await api.pickPdfFiles();
              const notes: string[] = [];
              const added: Array<{ key: string; name: string; data: Uint8Array; fileId: string }> = [];
              for (const f of got.files) {
                if (f.ok) added.push({ key: `file:${f.fileId}`, name: f.name, data: f.data, fileId: f.fileId });
                else notes.push(`${f.name}: ${f.message}`);
              }
              setSearchFiles((cur) => [...cur, ...added.filter((a) => !cur.some((c) => c.fileId === a.fileId))]);
              if (added.length > 0) notes.push(`Added ${added.length} file${added.length === 1 ? '' : 's'} to the search.`);
              return notes;
            }}
            removeExtra={(key) => setSearchFiles((cur) => cur.filter((f) => f.key !== key))}
            clearExtras={() => setSearchFiles([])}
            onClear={() => {
              searchMark.current = null;
              if (pageParentRef.current) clearHighlights(pageParentRef.current);
            }}
            onOpenHit={(result, page, occurrence, request) => {
              void (async () => {
                let docId = store.get(result.sourceId)?.id ?? null;
                if (!docId) {
                  let f: { name: string; data: Uint8Array; fileId: string } | undefined = searchFiles.find((x) => x.key === result.sourceId);
                  if (result.sourceId.startsWith('index:')) {
                    const got = await window.paperwright?.searchIndex('open', result.sourceId.slice('index:'.length));
                    if (!got?.ok) return store.setNotice(`${result.name} could not be opened${got ? `: ${got.message}` : '. It may have been moved; update the index.'}`);
                    f = got;
                  }
                  if (!f) return;
                  const failure = await openFileBytes(getBrowserPdfEngine(), store, { name: f.name, data: f.data, fileId: f.fileId });
                  if (failure) return;
                  docId = store.getSnapshot().activeId;
                }
                if (!docId) return;
                store.activate(docId);
                searchMark.current = { docId, page, occurrence, query: request.query, matchCase: request.matchCase, wholeWord: request.wholeWord, regex: request.regex, navigated: false };
                setSearchTick((t) => t + 1);
              })();
            }}
          />
          {sidebarTab === 'comments' && activeDoc && activeId && (
            <CommentsPanel
              docId={activeId}
              documentKey={`${activeId}:${editState?.revision ?? 0}`}
              getBytes={() => activeDoc.edit?.bytes ?? null}
              editable={editable}
              busy={busy}
              author={author}
              onAuthor={setAuthor}
              onGoTo={(page) => view?.viewer.goToPage(page)}
              onChange={(page, id, contents) => runEdit({ kind: 'edit-annotation', page, id, contents })}
              onDelete={(page, id) => runEdit({ kind: 'delete-annotation', page, ids: [id] })}
              onFlatten={() => runEdit({ kind: 'flatten-annotations' })}
              onExport={async () => {
                const bytes = activeDoc.edit?.bytes;
                if (!bytes) throw new Error('no document');
                const r = await defaultEditRunner().exportComments(bytes, activeDoc.name);
                return { xml: r.xml, exported: r.exported, skipped: r.skipped.length };
              }}
              onImport={(text) => runEdit({ kind: 'import-comments', text })}
            />
          )}
          {sidebarTab === 'bookmarks' && activeDoc && activeId && (
            <BookmarksPanel
              docId={activeId}
              documentKey={`${activeId}:${editState?.revision ?? 0}`}
              getBytes={() => activeDoc.edit?.bytes ?? null}
              currentPage={viewerState?.currentPage ?? 1}
              pageCount={pageCount}
              editable={editable}
              readOnlyReason={readOnlyReason}
              busy={busy}
              onGoTo={(page) => view?.viewer.goToPage(page)}
              onCommit={(tree) => {
                const current = viewerState?.currentPage ?? 1;
                return controller.edit(activeId, { kind: 'bookmarks', tree }, () => current);
              }}
            />
          )}
        </aside>
        {showThumbs && snapshot.documents.length > 0 && (
          <Splitter
            label={sidebarTab === 'pages' ? 'Resize the page thumbnails panel' : 'Resize the side panel'}
            width={panelWidth}
            scale={prefs.uiScale}
            defaultWidth={sidebarTab === 'pages' ? DEFAULT_PREFERENCES.thumbsWidth : DEFAULT_PREFERENCES.sidebarWidth}
            max={maxPanelWidth}
            onPreview={setPreviewWidth}
            onCommit={(w) => {
              setPreviewWidth(null);
              void prefsClient.set(sidebarTab === 'pages' ? { thumbsWidth: w } : { sidebarWidth: w });
            }}
          />
        )}
        <main className={textCopyDenial(activeDoc?.access ?? null) ? 'pw-main pw-no-copy' : 'pw-main'} data-copy-restricted={textCopyDenial(activeDoc?.access ?? null) ? 'true' : undefined}>
          <div ref={pageParentRef} className="pw-page-parent" />
          {snapshot.documents.length === 0 && (
            <div className="pw-empty">
              <h1>Paperwright</h1>
              <p>Open a PDF, or drop one anywhere in this window.</p>
              <button type="button" onClick={() => void handleOpen()}>
                Open PDF…
              </button>
              {recent && recent.length > 0 && (
                <div className="pw-empty-recent">
                  <h2>Recent documents</h2>
                  <RecentList
                    items={recent.slice(0, 6)}
                    onOpen={(id) => void openRecentById(id)}
                    onLocate={(id) => void locateRecentById(id)}
                    onForget={(id) => void forgetRecentById(id)}
                  />
                </div>
              )}
            </div>
          )}
          {viewerState?.error && (
            <div className="pw-notice" role="alert">
              <pre>{viewerState.error}</pre>
            </div>
          )}
        </main>
        {showInfo && activeDoc && <InfoPanel document={activeDoc} />}
        {prefs.toolsPanel && <div className="pw-tools-host" ref={setToolsHost} />}
      </div>
      {dragging && <div className="pw-drop-overlay">Drop PDF files to open</div>}
      {modal?.kind === 'extract' && activeId && (
        <ExtractDialog
          pageCount={pageCount}
          initial={targetPages()}
          onCancel={() => setModal(null)}
          onConfirm={(pages) => {
            setModal(null);
            void controller.extract(activeId, pages);
          }}
        />
      )}
      {modal?.kind === 'replace-pages' && activeId && (
        <ReplacePagesDialog
          pageCount={pageCount}
          initial={targetPages()}
          pick={async () => {
            const source = await controller.pickSource(activeId, 'new', 'Use unprotected');
            return source ? { ...source, pageCount: (await defaultEditRunner().analyze(source.bytes)).pageCount } : null;
          }}
          onCancel={() => setModal(null)}
          onConfirm={(pages, source, sourcePages, keepAnnotations) => {
            setModal(null);
            runEdit({ kind: 'replace-pages', pages, source, sourcePages, keepAnnotations }, () => (pages[0] as number) + 1);
          }}
        />
      )}
      {modal?.kind === 'crop' && activeId && activeDoc && (
        <CropDialog
          pageCount={pageCount}
          selected={targetPages()}
          getSize={(page) => activeDoc.session.getPageGeometry(page).then((g) => g.size, () => null)}
          onCancel={() => setModal(null)}
          onConfirm={(pages, margins) => {
            setModal(null);
            runEdit({ kind: 'crop', pages, margins });
          }}
        />
      )}
      {modal?.kind === 'add-picture' && activeId && activeDoc && (
        <AddPictureDialog
          page={viewerState?.currentPage ?? 1}
          pageSize={linksPageSize}
          onCancel={() => setModal(null)}
          onConfirm={(page, spec) => {
            setModal(null);
            runEdit({ kind: 'add-image', page, spec });
          }}
        />
      )}
      {modal?.kind === 'background' && activeId && activeDoc && (
        <BackgroundDialog
          pageCount={pageCount}
          selected={targetPages().map((p) => p - 1)}
          currentPage={viewerState?.currentPage ?? 1}
          onCancel={() => setModal(null)}
          onConfirm={(pages, spec) => {
            setModal(null);
            runEdit({ kind: 'background', pages, spec });
          }}
        />
      )}
      {modal?.kind === 'crop-picture' && activeId && (
        <CropPictureDialog
          object={modal.object}
          onCancel={() => setModal(null)}
          onConfirm={(margins) => {
            const { page, object } = modal;
            setModal(null);
            runEdit({ kind: 'object', page: page - 1, object: object.id, objectKind: object.kind, action: { type: 'crop', margins } });
          }}
        />
      )}
      {modal?.kind === 'destinations' && activeId && activeDoc && (
        <DestinationsDialog
          getBytes={() => activeDoc.edit?.bytes ?? null}
          pageCount={pageCount}
          currentPage={viewerState?.currentPage ?? 1}
          editable={editable}
          readOnlyReason={readOnlyReason}
          onCancel={() => setModal(null)}
          onConfirm={(destinations) => {
            setModal(null);
            runEdit({ kind: 'destinations', destinations });
          }}
        />
      )}
      {modal?.kind === 'page-labels' && activeId && activeDoc && (
        <PageLabelsDialog
          getBytes={() => activeDoc.edit?.bytes ?? null}
          pageCount={pageCount}
          currentPage={viewerState?.currentPage ?? 1}
          editable={editable}
          readOnlyReason={readOnlyReason}
          onCancel={() => setModal(null)}
          onConfirm={(ranges) => {
            setModal(null);
            runEdit({ kind: 'page-labels', ranges });
          }}
        />
      )}
      {modal?.kind === 'links' && activeId && activeDoc && (
        <LinksDialog
          getBytes={() => activeDoc.edit?.bytes ?? null}
          page={viewerState?.currentPage ?? 1}
          pageCount={pageCount}
          pageSize={linksPageSize}
          editable={editable}
          readOnlyReason={readOnlyReason}
          onGoTo={(page) => view?.viewer.goToPage(page)}
          onCancel={() => setModal(null)}
          onConfirm={(page, links) => {
            setModal(null);
            runEdit({ kind: 'links', page, links });
          }}
        />
      )}
      {modal?.kind === 'resize' && activeId && activeDoc && (
        <ResizeDialog
          pageCount={pageCount}
          selected={targetPages()}
          getSize={(page) => activeDoc.session.getPageGeometry(page).then((g) => g.size, () => null)}
          onCancel={() => setModal(null)}
          onConfirm={(pages, size) => {
            setModal(null);
            runEdit({ kind: 'resize', pages, ...size });
          }}
        />
      )}
      {(modal?.kind === 'header-footer' || modal?.kind === 'page-numbers') && activeId && (
        <HeaderFooterDialog
          key={modal.kind}
          title={modal.kind === 'page-numbers' ? 'Page numbers' : 'Header and footer'}
          initial={modal.kind === 'page-numbers' ? { 'footer-center': 'Page {page} of {pages}' } : undefined}
          pageCount={pageCount}
          selected={targetPages()}
          onCancel={() => setModal(null)}
          onConfirm={(pages, specs) => {
            setModal(null);
            void stampWithFonts(specs).then((ready) => runEdit({ kind: 'stamp', pages, specs: ready }));
          }}
        />
      )}
      {modal?.kind === 'replace-text' && activeId && (
        <ReplaceTextDialog
          pageCount={pageCount}
          selected={targetPages()}
          onCancel={() => setModal(null)}
          onConfirm={(request) => {
            setModal(null);
            runEdit({ kind: 'replace-text', find: request.find, replace: request.replace, matchCase: request.matchCase, wholeWord: request.wholeWord, ...(request.pages ? { pages: request.pages } : {}) });
          }}
        />
      )}
      {newField && activeId && (
        <NewFieldDialog
          type={newField.type}
          rect={newField.rect}
          existing={fieldList ?? []}
          onCancel={() => setNewField(null)}
          onConfirm={(field) => {
            const target = newField;
            setNewField(null);
            runEdit({ kind: 'add-form-field', page: target.page - 1, field });
            setFillForm(true);
          }}
        />
      )}
      {passwordAsk && (
        <PasswordDialog
          fileName={passwordAsk.name}
          wrong={passwordAsk.wrong}
          onCancel={() => {
            passwordAsk.resolve(null);
            setPasswordAsk(null);
          }}
          onConfirm={(pw) => {
            passwordAsk.resolve(pw);
            setPasswordAsk(null);
          }}
        />
      )}
      {certificateAsk && (
        <CertificateDialog
          fileName={certificateAsk.name}
          problem={certificateAsk.problem}
          onCancel={() => {
            certificateAsk.resolve(null);
            setCertificateAsk(null);
          }}
          onConfirm={(data, password) => {
            certificateAsk.resolve({ data, password });
            setCertificateAsk(null);
          }}
        />
      )}
      {outputAsk && (
        <OutputProtectionDialog
          message={outputAsk.message}
          onCancel={() => {
            outputAsk.resolve(null);
            setOutputAsk(null);
          }}
          onChoose={(choice) => {
            outputAsk.resolve(choice);
            setOutputAsk(null);
          }}
        />
      )}
      {confirmAsk && (
        <ConfirmDialog
          message={confirmAsk.message}
          okLabel={confirmAsk.okLabel}
          onCancel={() => {
            confirmAsk.resolve(false);
            setConfirmAsk(null);
          }}
          onConfirm={() => {
            confirmAsk.resolve(true);
            setConfirmAsk(null);
          }}
        />
      )}
      {modal?.kind === 'signatures' && activeId && (
        <SignaturesDialog
          reports={activeDoc?.signatures}
          trusted={trustedList}
          onClose={() => setModal(null)}
          onTrustFile={async (file) => {
            try {
              const added = addTrustedFromFile(new Uint8Array(await file.arrayBuffer()));
              setTrustedList(await describeTrusted());
              const bytes = activeDoc?.edit?.bytes;
              if (bytes) void scanSignatures(store, activeId, bytes);
              return added === 0 ? 'That certificate is already trusted.' : null;
            } catch {
              return 'That file is not a certificate.';
            }
          }}
          onAddValidation={async (files) => {
            const outcome = await controller.addValidation(activeId, await Promise.all(files.map(async (f) => new Uint8Array(await f.arrayBuffer()))));
            if (outcome.ok) {
              setModal(null);
              store.setNotice(outcome.summary);
              return null;
            }
            return outcome.message === '' ? null : outcome.message;
          }}
          onUntrust={(fp) => {
            void removeTrusted(fp).then(async () => {
              setTrustedList(await describeTrusted());
              const bytes = activeDoc?.edit?.bytes;
              if (bytes) void scanSignatures(store, activeId, bytes);
            });
          }}
        />
      )}
      {modal?.kind === 'sign' && activeId && activeDoc && (
        <SignDialog
          pageCount={activeDoc.info?.pageCount ?? 1}
          page={signBox?.page ?? Math.max(1, viewerState?.currentPage ?? 1)}
          rect={signBox !== null}
          emptyFields={(activeDoc.signatures ?? []).filter((x) => x.verdict === 'unsigned').map((x) => x.fieldName)}
          canCertify={(activeDoc.signatures ?? []).every((x) => x.verdict === 'unsigned')}
          onCancel={() => {
            setModal(null);
            setAnnotTool(null);
          }}
          onSubmit={async (request) => {
            const outcome = await controller.sign(activeId, { ...request, ...(signBox ? { page: signBox.page, displayRect: signBox.rect } : {}) });
            if (outcome.ok) {
              setModal(null);
              setAnnotTool(null);
              return null;
            }
            return outcome.message === '' ? null : outcome.message;
          }}
        />
      )}
      {modal?.kind === 'protect' && activeId && (
        <ProtectDialog
          onCancel={() => setModal(null)}
          onConfirm={(settings) => {
            setModal(null);
            void controller.protect(activeId, settings, () => viewerState?.currentPage ?? 1);
          }}
        />
      )}
      {modal?.kind === 'fields' && activeId && (
        <FieldsDialog
          fields={fieldList}
          onClose={() => setModal(null)}
          onChange={(name, changes) => {
            setModal(null);
            runEdit({ kind: 'edit-form-field', name, changes });
          }}
          onDelete={(name) => {
            setModal(null);
            runEdit({ kind: 'delete-form-field', name });
          }}
          onTabOrder={(order) => {
            setModal(null);
            runEdit({ kind: 'form-tab-order', pages: Array.from({ length: pageCount }, (_, i) => i), order });
          }}
        />
      )}
      <input
        ref={pictureInput}
        type="file"
        aria-label="Stamp picture"
        accept="image/png,image/jpeg"
        hidden
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = '';
          if (!file) return setStampChoice('');
          if (file.size > 20 * 1024 * 1024) {
            setStampChoice('');
            return store.setNotice('That picture is larger than 20 MB.');
          }
          const request = stampRequest.current;
          void file.arrayBuffer().then((buffer) => {
            // A different stamp (or tool) was chosen while the picture was being read: this one is stale and must not re-arm the stamp tool.
            if (request !== stampRequest.current) return;
            const bytes = new Uint8Array(buffer);
            const format = bytes[0] === 0x89 && bytes[1] === 0x50 ? 'png' : bytes[0] === 0xff && bytes[1] === 0xd8 ? 'jpeg' : null;
            if (!format) {
              setStampChoice('');
              return store.setNotice('Choose a PNG or JPEG picture.');
            }
            stampArtRef.current = { name: 'Picture', image: { format, bytes } };
            setStampArmed('Picture');
            setAnnotTool('stamp');
            setCommentBar(true);
          });
        }}
      />
      {modal?.kind === 'stamp-custom' && (
        <CustomStampDialog
          author={author.trim() || 'Reviewer'}
          onCancel={() => {
            setModal(null);
            setStampChoice('');
          }}
          onConfirm={(lines) => {
            setModal(null);
            stampArtRef.current = { name: 'Custom', lines };
            setStampArmed('Custom');
            setAnnotTool('stamp');
            setCommentBar(true);
          }}
        />
      )}
      {modal?.kind === 'form-data' && activeId && (
        <FormDataDialog
          load={async (format) => {
            const bytes = activeDoc?.edit?.bytes;
            return bytes ? defaultEditRunner().exportFormData(bytes, format) : '';
          }}
          onCancel={() => setModal(null)}
          onImport={(format, text) => {
            setModal(null);
            runEdit({ kind: 'import-form-data', format, text });
          }}
        />
      )}
      {modal?.kind === 'mark-text' && activeId && (
        <MarkTextDialog
          pageCount={pageCount}
          selected={targetPages()}
          onCancel={() => setModal(null)}
          onConfirm={(request) => {
            setModal(null);
            const bytes = activeDoc?.edit?.bytes;
            if (!bytes) return;
            const key = marksKey;
            void defaultEditRunner()
              .findText(bytes, { find: request.find, matchCase: request.matchCase, wholeWord: request.wholeWord }, request.pages?.map((p) => p - 1))
              .then((found) => {
                const list = found.flatMap((f) => f.rects.map((rect) => ({ page: f.page + 1, rect })));
                if (list.length === 0) return store.setNotice(`"${request.find}" was not found.`);
                setMarks((m) => ({ key, list: [...(m.key === key ? m.list : []), ...list] }));
                setAnnotTool('redact');
                store.setNotice(`Marked ${list.length} place${list.length === 1 ? '' : 's'}. Choose Apply redactions to remove them.`);
              })
              .catch(() => store.setNotice('The text could not be searched.'));
          }}
        />
      )}
      {modal?.kind === 'colour' && activeId && (
        <ColourDialog
          inspect={async (options) => {
            const bytes = store.get(activeId)?.edit?.bytes;
            if (!bytes) throw new Error('The document is not ready.');
            return defaultEditRunner().inspectColour(bytes, options);
          }}
          apply={async (action) => {
            const current = viewerState?.currentPage ?? 1;
            return controller.edit(activeId, { kind: 'colour', action }, stayPut);
          }}
          onClose={() => setModal(null)}
        />
      )}
      {modal?.kind === 'transparency' && activeId && (
        <TransparencyDialog
          pageCount={pageCount}
          currentPage={viewerState?.currentPage ?? 1}
          inspect={async (pages, dpi) => {
            const bytes = store.get(activeId)?.edit?.bytes;
            if (!bytes) throw new Error('The document is not ready.');
            return (await defaultEditRunner().inspectTransparency(bytes, { pages, dpi })).report;
          }}
          apply={async (pages, dpi, progress) => {
            const bytes = store.get(activeId)?.edit?.bytes;
            if (!bytes) throw new Error('The document is not ready.');
            const { report, jobs } = await defaultEditRunner().inspectTransparency(bytes, { pages, dpi, jobs: true });
            const rasters = [];
            for (const job of jobs) {
              progress(rasters.length + 1, jobs.length);
              const drawn = await controller.rasterize(job.bytes, job.width, job.height);
              rasters.push({ id: job.id, width: drawn.width, height: drawn.height, rgb: drawn.rgb });
            }
            const current = viewerState?.currentPage ?? 1;
            const ok = await controller.edit(activeId, { kind: 'flatten-transparency', pages, dpi, rasters }, stayPut);
            const done = jobs.length;
            return { ok, messages: ok ? [`Flattened ${done} region${done === 1 ? '' : 's'} on ${report.pages.filter((p) => p.paints.length > 0 && !p.refusal).length} page(s). What changed and what remains is listed in the message above the page. Use Undo to go back.`] : [] };
          }}
          onClose={() => setModal(null)}
        />
      )}
      {modal?.kind === 'batch' && (
        <BatchDialog
          pick={async () => {
            const api = window.paperwright;
            if (!api) throw new Error('Batch work is only available in the desktop app.');
            const got = await api.pickPdfFiles();
            const files: Array<{ name: string; bytes: Uint8Array }> = [];
            const problems: string[] = [];
            for (const f of got.files) {
              if (f.ok) files.push({ name: f.name, bytes: f.data });
              else problems.push(`${f.name}: ${f.message}`);
            }
            return { files, problems };
          }}
          run={async (files, choice, signal, onProgress) => {
            const runner = defaultEditRunner();
            const where = {
              signal,
              onProgress,
              apply: (bytes: Uint8Array, op: EditOperation, s?: AbortSignal) => runner.apply(bytes, op, { signal: s }),
              findText: (bytes: Uint8Array, find: { find: string; matchCase: boolean; wholeWord: boolean }, s?: AbortSignal) => runner.findText(bytes, find, undefined, { signal: s }),
              findWatermarks: (bytes: Uint8Array, s?: AbortSignal) => runner.findWatermarks(bytes, { signal: s }),
              pageCount: async (bytes: Uint8Array, s?: AbortSignal) => (await runner.analyze(bytes, { signal: s })).pageCount,
            };
            if (choice.workflow === 'bates') {
              const r = await batesBatch(files, choice.params, where);
              return { results: r.results, index: r.index, csv: r.index.length > 0 ? batesIndexCsv(r.index) : null };
            }
            return { results: await stepsBatch(files, choice.steps, where), index: [], csv: null };
          }}
          save={async (items, index) => {
            const api = window.paperwright;
            if (!api) throw new Error('Files can only be saved in the desktop app.');
            const r = await api.exportFiles(items, 'Choose a folder for the results (existing files are never overwritten)');
            if (!r.ok) return r.canceled ? [] : [r.message || 'The files could not be saved.'];
            // A result whose name was taken in that folder was saved as "name (2).pdf": the index must name the file really saved,
            // so it is written afterwards, into the same folder, from the names the main process reports.
            const saved = new Map(items.map((it, i) => [it.name, r.names[i] ?? it.name]));
            const renamed = items.filter((it) => saved.get(it.name) !== it.name).map((it) => `${it.name} was already in that folder, so this result was saved as ${saved.get(it.name)}.`);
            let count = r.names.length;
            const notes = [...renamed, ...r.notes];
            if (index && index.length > 0) {
              const csv = batesIndexCsv(index.map((row) => ({ ...row, output: saved.get(row.output) ?? row.output })));
              const more = r.folderToken ? await api.exportMoreFiles(r.folderToken, [{ name: 'bates-index.csv', bytes: new TextEncoder().encode(csv) }]) : null;
              if (more?.ok) {
                count += more.names.length;
                if (more.names[0] !== 'bates-index.csv') notes.push(`The production index was saved as ${more.names[0]}.`);
              } else notes.push(`The production index could not be saved: ${more?.message || 'the folder is no longer known'}.`);
            }
            return [`Saved ${count} file${count === 1 ? '' : 's'}.`, ...notes];
          }}
          saved={prefs.workflows}
          onChangeSaved={async (list) => {
            await prefsClient.set({ workflows: list });
            if (prefsClient.problem) throw new Error(prefsClient.problem);
          }}
          onClose={() => setModal(null)}
        />
      )}
      {modal?.kind === 'compare' && activeId && (
        <CompareDialog
          documents={snapshot.documents.map((d) => ({ id: d.id, name: d.name, pageCount: d.session?.numPages ?? 0 }))}
          activeId={activeId}
          start={async (otherId, options, signal, onProgress) => {
            const a = store.get(activeId);
            const b = store.get(otherId);
            if (!a?.edit?.bytes || !b?.edit?.bytes) throw new Error('A document is not ready.');
            return CompareSession.start({
              engine: getBrowserPdfEngine(),
              bytesA: a.edit.bytes,
              bytesB: b.edit.bytes,
              nameA: a.name,
              nameB: b.name,
              options,
              blockedA: compareDenial(a.access ?? null) ? `${a.name}: ${compareDenial(a.access ?? null)} Only the pictures of the pages are compared, and no report can be saved.` : null,
              blockedB: compareDenial(b.access ?? null) ? `${b.name}: ${compareDenial(b.access ?? null)} Only the pictures of the pages are compared, and no report can be saved.` : null,
              signal,
              onProgress,
            });
          }}
          saveReport={async (bytes, name) => {
            const api = window.paperwright;
            if (!api) throw new Error('Files can only be saved in the desktop app.');
            const r = await api.exportFile(bytes, name);
            return r.ok ? r.names : [];
          }}
          onClose={() => setModal(null)}
        />
      )}
      {modal?.kind === 'print' && activeDoc && (
        <PrintDialog
          key={activeDoc.id}
          pageCount={activeDoc.session.numPages}
          currentPage={viewerState?.currentPage ?? 1}
          selectedPages={selection.map((p) => p - 1)}
          blocked={printDenial(activeDoc.access ?? null)}
          lowQuality={activeDoc.access?.openedAs === 'user' && !activeDoc.access.permissions.printHighQuality}
          loadPages={async () => (await activeDoc.session.getAllPageGeometries()).map((g, index) => ({ index, width: g.size.width, height: g.size.height }))}
          draw={(sheet, dpi, options) => drawSheet(activeDoc.session, sheet, dpi, options)}
          print={async (sheets, dpi, options, copies, signal, onProgress) => {
            const api = window.paperwright;
            const first = sheets[0];
            if (!api || !first) return { ok: false, canceled: false, message: 'Printing is only available in the desktop app.' };
            const ready = await prepareSheets(activeDoc.session, sheets, dpi, options, { signal, onProgress });
            try {
              return await api.print({ width: first.width, height: first.height, copies, grey: options.grey });
            } finally {
              ready.dispose();
            }
          }}
          onClose={() => setModal(null)}
        />
      )}
      {modal?.kind === 'convert' && (
        <ConvertDialog
          status={async () => {
            const api = window.paperwright;
            if (!api) return { available: false, version: '', extensions: [], message: 'The office converter is only available in the desktop app.' };
            return api.convertStatus();
          }}
          pageCount={activeDoc?.session?.numPages ?? 1}
          currentPage={viewerState?.currentPage ?? 1}
          blocked={activeId ? textCopyDenial(activeDoc?.access ?? null) : null}
          exportPdf={async (kind, pages, { dpi, quality }, signal, onProgress) => {
            const bytes = activeId ? store.get(activeId)?.edit?.bytes : undefined;
            if (!bytes || !activeId) throw new Error('Open a PDF first.');
            const denied = textCopyDenial(store.get(activeId)?.access ?? null);
            if (denied) throw new Error(denied);
            const base = (store.get(activeId)?.name ?? 'document').replace(/\.pdf$/i, '') || 'document';
            if (kind === 'png' || kind === 'jpeg' || kind === 'tiff') {
              const engine = getBrowserPdfEngine();
              const count = activeDoc?.session?.numPages ?? 1;
              const list = pages ?? Array.from({ length: count }, (_, i) => i);
              const out: Array<{ name: string; bytes: Uint8Array }> = [];
              const notes: string[] = [];
              const tiff = kind === 'tiff' ? new TiffWriter() : null;
              for (const [i, p] of list.entries()) {
                if (signal.aborted) throw new Error('The conversion was cancelled.');
                onProgress(i, list.length);
                const r = await renderPageImage(engine, bytes, p, dpi, kind === 'tiff' ? 'rgba' : kind, quality);
                if (r.dpi !== dpi) notes.push(`Page ${p + 1} is very large, so it was drawn at ${r.dpi} dpi.`);
                if (tiff) await tiff.addPage(r.data, r.width, r.height, r.dpi);
                else out.push({ name: `${base}-page-${String(p + 1).padStart(3, '0')}.${kind === 'png' ? 'png' : 'jpg'}`, bytes: r.data as Uint8Array });
              }
              if (tiff) return { files: [{ name: `${base}.tiff`, bytes: tiff.finish() }], summary: `${tiff.pages} page${tiff.pages === 1 ? '' : 's'}`, warnings: notes };
              return { files: out, summary: `${out.length} picture${out.length === 1 ? '' : 's'}`, warnings: notes };
            }
            if (signal.aborted) throw new Error('The conversion was cancelled.');
            const r = await convertPdfTo(getBrowserPdfEngine(), bytes, kind, pages);
            return { files: [{ name: `${base}.${r.extension}`, bytes: r.bytes }], summary: r.summary, warnings: r.warnings };
          }}
          saveFiles={async (items) => {
            const api = window.paperwright;
            if (!api) throw new Error('Files can only be saved in the desktop app.');
            if (items.length === 0) return [];
            const r = items.length === 1 ? await api.exportFile((items[0] as { bytes: Uint8Array }).bytes, (items[0] as { name: string }).name) : await api.exportFiles(items, 'Choose a folder for the converted files (existing files are never overwritten)');
            return r.ok ? r.names : [];
          }}
          pick={async () => {
            const api = window.paperwright;
            if (!api) throw new Error('Files can only be chosen in the desktop app.');
            const got = await api.pickConvertFiles();
            const files: Array<{ name: string; data: Uint8Array }> = [];
            const problems: string[] = [];
            for (const f of got.files) {
              if (f.ok) files.push({ name: f.name, data: f.data });
              else problems.push(`${f.name}: ${f.message}`);
            }
            return { files, problems };
          }}
          importFiles={async (files, options, signal, onProgress) => {
            const api = window.paperwright;
            const status = api ? await api.convertStatus().catch(() => null) : null;
            const r = await runImport(
              files,
              options,
              { available: status?.available === true, convert: async (bytes, ext) => (api ? api.convertOffice({ id: `cv${Date.now().toString(36)}`, extension: ext, bytes }) : { ok: false, message: 'The office converter is only available in the desktop app.' }) },
              { signal, onProgress },
            );
            return r;
          }}
          openAsTabs={async (items) => {
            for (const f of items) {
              const failure = await openFileBytes(getBrowserPdfEngine(), store, { name: f.name, data: f.bytes });
              if (failure) throw new Error(`${f.name}: ${failure.message}`);
            }
          }}
          onClose={() => setModal(null)}
        />
      )}
      {modal?.kind === 'ocr' && activeId && (
        <OcrDialog
          status={async () => {
            const api = window.paperwright;
            if (!api) return { available: false, version: '', languages: [], orientation: false, message: 'Recognition is only available in the desktop app.' };
            return api.ocrStatus();
          }}
          pageCount={activeDoc?.session?.numPages ?? 1}
          currentPage={viewerState?.currentPage ?? 1}
          blocked={denial({ kind: 'ocr-apply', pages: [] }, activeDoc?.access ?? null)}
          hasTags={ocrTags}
          recognize={async (options, signal, onProgress) => {
            const bytes = store.get(activeId)?.edit?.bytes;
            const api = window.paperwright;
            if (!bytes || !api) throw new Error('The document is not ready.');
            return ocrDocument(getBrowserPdfEngine(), bytes, options, ocrBridge(api), { signal, onProgress: (done, total) => onProgress(done, total) });
          }}
          picture={async (page) => {
            const bytes = store.get(activeId)?.edit?.bytes;
            if (!bytes) throw new Error('The document is not ready.');
            const r = await renderPageImage(getBrowserPdfEngine(), bytes, page, 110, 'jpeg', 85);
            return { url: URL.createObjectURL(new Blob([r.data as Uint8Array<ArrayBuffer>], { type: 'image/jpeg' })), width: (r.width * 72) / r.dpi, height: (r.height * 72) / r.dpi };
          }}
          apply={async (result) => {
            const current = viewerState?.currentPage ?? 1;
            return controller.edit(activeId, { kind: 'ocr-apply', pages: result.payload }, stayPut);
          }}
          removeLayer={async (pages) => {
            const current = viewerState?.currentPage ?? 1;
            return controller.edit(activeId, { kind: 'ocr-remove', pages }, stayPut);
          }}
          batchPick={async () => {
            const api = window.paperwright;
            if (!api) throw new Error('Batch work is only available in the desktop app.');
            const got = await api.pickPdfFiles();
            const files: Array<{ name: string; bytes: Uint8Array }> = [];
            const problems: string[] = [];
            for (const f of got.files) {
              if (f.ok) files.push({ name: f.name, bytes: f.data });
              else problems.push(`${f.name}: ${f.message}`);
            }
            return { files, problems };
          }}
          batchRun={async (files, options, signal, onProgress) => {
            const api = window.paperwright;
            if (!api) throw new Error('Batch work is only available in the desktop app.');
            const runner = defaultEditRunner();
            const out: BatchOcrOutcome[] = [];
            for (let i = 0; i < files.length; i++) {
              const f = files[i] as { name: string; bytes: Uint8Array };
              if (signal.aborted) {
                out.push({ name: f.name, bytes: null, summary: 'Stopped before this file.' });
                continue;
              }
              onProgress(i, files.length, f.name);
              try {
                if (await isEncrypted(f.bytes)) throw new Error('It is protected. Open it here first (the password is asked for), then recognize it from its own tab.');
                const r = await ocrDocument(getBrowserPdfEngine(), f.bytes, { ...options, pages: undefined }, ocrBridge(api), { signal });
                if (r.payload.length === 0) {
                  out.push({ name: f.name, bytes: null, summary: `No text added (${r.reports.map((x) => x.status).filter((v, j, a) => a.indexOf(v) === j).join(', ') || 'no pages'}).` });
                  continue;
                }
                const applied = await runner.apply(f.bytes, { kind: 'ocr-apply', pages: r.payload }, { signal });
                out.push({ name: f.name, bytes: applied.bytes, summary: `Text added to ${r.payload.length} of ${r.reports.length} pages.` });
              } catch (e) {
                out.push({ name: f.name, bytes: null, summary: signal.aborted ? 'Stopped.' : `Failed: ${e instanceof Error ? e.message : 'unknown error'}` });
              }
            }
            return out;
          }}
          batchSave={async (items) => {
            const api = window.paperwright;
            if (!api) throw new Error('Files can only be saved in the desktop app.');
            const r = await api.exportFiles(items, 'Choose a folder for the searchable copies (existing files are never overwritten)');
            return r.ok ? r.names : [];
          }}
          onClose={() => setModal(null)}
        />
      )}
      {modal?.kind === 'attachments' && activeId && (
        <AttachmentsDialog
          list={async () => {
            const bytes = store.get(activeId)?.edit?.bytes;
            if (!bytes) throw new Error('The document is not ready.');
            return defaultEditRunner().listAttachments(bytes);
          }}
          portfolio={async () => {
            const bytes = store.get(activeId)?.edit?.bytes;
            if (!bytes) throw new Error('The document is not ready.');
            return defaultEditRunner().readPortfolio(bytes);
          }}
          add={async () => {
            const api = window.paperwright;
            if (!api) throw new Error('Files can only be attached in the desktop app.');
            const picked = await api.pickDataFile();
            if (picked.canceled) return [];
            if (!picked.ok) return [`${picked.name}: ${picked.message}`];
            const current = viewerState?.currentPage ?? 1;
            const ok = await controller.edit(activeId, { kind: 'attachment-add', name: picked.name, bytes: picked.data, modified: picked.modified }, stayPut);
            return ok ? [`Attached ${picked.name}. Use Undo to take it out again.`] : [`${picked.name} could not be attached.`];
          }}
          extract={async (ids) => {
            const api = window.paperwright;
            const bytes = store.get(activeId)?.edit?.bytes;
            if (!api || !bytes) throw new Error('Files can only be saved in the desktop app.');
            const got = await defaultEditRunner().extractAttachments(bytes, ids);
            const notes = [...got.problems];
            for (const f of got.files) if (f.checksumMatches === false) notes.push(`${f.name}: the stored checksum does not match the data (the file may be damaged).`);
            if (got.files.length === 0) return notes;
            const r = got.files.length === 1 ? await api.exportFile((got.files[0] as { bytes: Uint8Array }).bytes, (got.files[0] as { name: string }).name) : await api.exportFiles(got.files.map((f) => ({ name: f.name, bytes: f.bytes })), 'Choose a folder for the attachments');
            if (!r.ok) return r.canceled ? notes : [...notes, r.message || 'The files could not be saved.'];
            return [`Saved ${r.names.join(', ')}.`, ...notes, ...r.notes];
          }}
          remove={async (ids) => {
            const current = viewerState?.currentPage ?? 1;
            return controller.edit(activeId, { kind: 'attachment-remove', ids }, stayPut);
          }}
          setPortfolio={(on, view, initial) => controller.edit(activeId, { kind: 'portfolio', on, view, initial }, stayPut)}
          onClose={() => setModal(null)}
        />
      )}
      {modal?.kind === 'pdfa' && activeId && (
        <PdfaDialog
          inspect={async (profile) => {
            const bytes = store.get(activeId)?.edit?.bytes;
            if (!bytes) throw new Error('The document is not ready.');
            return defaultEditRunner().inspectPdfa(bytes, profile);
          }}
          apply={async (action) => {
            const current = viewerState?.currentPage ?? 1;
            return controller.edit(activeId, { kind: 'pdfa', action }, stayPut);
          }}
          onClose={() => setModal(null)}
        />
      )}
      {modal?.kind === 'preflight' && activeId && (
        <PreflightDialog
          inspect={async (profile, minImageDpi, maxInkPercent) => {
            const bytes = store.get(activeId)?.edit?.bytes;
            if (!bytes) throw new Error('The document is not ready.');
            return defaultEditRunner().preflight(bytes, { profile, minImageDpi, maxInkPercent });
          }}
          apply={async (action) => {
            const current = viewerState?.currentPage ?? 1;
            return controller.edit(activeId, { kind: 'print', action }, stayPut);
          }}
          prepare={(options) => controller.edit(activeId, { kind: 'prepare-pdfx', ...options }, stayPut)}
          documentName={activeDoc?.name ?? ''}
          onClose={() => setModal(null)}
        />
      )}
      {modal?.kind === 'accessibility' && activeId && (
        <AccessibilityDialog
          inspect={async () => {
            const bytes = store.get(activeId)?.edit?.bytes;
            if (!bytes) throw new Error('The document is not ready.');
            return defaultEditRunner().inspectAccessibility(bytes);
          }}
          apply={async (action) => {
            const current = viewerState?.currentPage ?? 1;
            const op = action.type === 'field-label' ? ({ kind: 'edit-form-field', name: action.field, changes: { tooltip: action.label } } as const) : ({ kind: 'accessibility', action } as const);
            return controller.edit(activeId, op, stayPut);
          }}
          onClose={() => setModal(null)}
        />
      )}
      {modal?.kind === 'optimize' && activeId && (
        <OptimizeDialog
          estimate={async (preset, dpi, quality) => {
            const bytes = activeDoc?.edit?.bytes;
            if (!bytes) throw new Error('The document is not ready.');
            const result = await defaultEditRunner().apply(bytes, { kind: 'optimize', preset, imageDpi: dpi, quality });
            return { before: bytes.length, after: result.bytes.length, notes: result.warnings.filter((w) => w.code !== 'optimize-size').map((w) => w.message) };
          }}
          onCancel={() => setModal(null)}
          onConfirm={(preset, dpi, quality) => {
            setModal(null);
            runEdit({ kind: 'optimize', preset, imageDpi: dpi, quality });
          }}
        />
      )}
      {modal?.kind === 'hidden-data' && activeId && (
        <HiddenDataDialog
          items={hidden}
          onCancel={() => setModal(null)}
          onConfirm={(kinds) => {
            setModal(null);
            const has = (k: (typeof kinds)[number]): boolean => kinds.includes(k);
            runEdit({ kind: 'sanitize', metadata: has('metadata'), attachments: has('attachments'), javascript: has('javascript'), thumbnails: has('thumbnails'), comments: has('comments'), bookmarks: has('bookmarks'), unusedResources: has('unusedResources') });
          }}
        />
      )}
      {modal?.kind === 'remove-watermark' && activeId && (
        <RemoveWatermarkDialog
          listing={watermarks}
          onCancel={() => setModal(null)}
          preview={async (ids, pageIndex, beforeCanvas, afterCanvas) => {
            const bytes = activeDoc?.edit?.bytes;
            if (!bytes) return;
            await controller.renderPreview(bytes, pageIndex, beforeCanvas, 260);
            if (ids.length === 0) return controller.renderPreview(bytes, pageIndex, afterCanvas, 260);
            const result = await defaultEditRunner().apply(bytes, { kind: 'remove-watermarks', ids });
            await controller.renderPreview(result.bytes, pageIndex, afterCanvas, 260);
          }}
          onConfirm={(ids) => {
            setModal(null);
            runEdit({ kind: 'remove-watermarks', ids });
          }}
        />
      )}
      {modal?.kind === 'watermark' && activeId && (
        <WatermarkDialog
          pageCount={pageCount}
          selected={targetPages()}
          onCancel={() => setModal(null)}
          onConfirm={(pages, specs) => {
            setModal(null);
            void stampWithFonts(specs).then((ready) => runEdit({ kind: 'stamp', pages, specs: ready }));
          }}
        />
      )}
      {modal?.kind === 'split' && activeId && (
        <SplitDialog
          pageCount={pageCount}
          onCancel={() => setModal(null)}
          onConfirm={(groups) => {
            setModal(null);
            void controller.split(activeId, groups);
          }}
        />
      )}
      {modal?.kind === 'merge' && (
        <MergeDialog
          openDocuments={snapshot.documents}
          onPick={() => controller.pickForMerge()}
          onCancel={() => setModal(null)}
          onConfirm={(inputs) => {
            setModal(null);
            void controller.merge(inputs);
          }}
        />
      )}
      {desktopModal === 'prefs' && (
        <PreferencesDialog prefs={prefs} system={system} problem={prefsClient.problem} onChange={(patch) => void prefsClient.set(patch)} onShortcuts={() => setDesktopModal('shortcuts')} onClose={() => setDesktopModal(null)} />
      )}
      {desktopModal === 'shortcuts' && (
        <ShortcutsDialog
          commands={[...appCommandsRef.current, ...toolCommandsRef.current.filter((t) => !appCommandsRef.current.some((c) => c.id === t.id))]}
          choices={prefs.shortcuts}
          onChange={(shortcuts) => void prefsClient.set({ shortcuts })}
          onClose={() => setDesktopModal(null)}
        />
      )}
      {desktopModal === 'recent' && (
        <RecentDialog
          items={recent}
          onOpen={(id) => void openRecentById(id)}
          onLocate={(id) => void locateRecentById(id)}
          onForget={(id) => void forgetRecentById(id)}
          onClear={() => void forgetRecentById(null)}
          onClose={() => setDesktopModal(null)}
        />
      )}
      {recoverable !== null && recoverable.length > 0 && modal === null && (
        <RecoveryDialog
          items={recoverable}
          busy={recoveryBusy}
          onClose={() => setRecoverable(null)}
          onRecover={(id) => {
            setRecoveryBusy(true);
            void recoverOne(id).finally(() => setRecoveryBusy(false));
          }}
          onDiscard={(id) => {
            void window.paperwright?.recoveryForget(id).then(() => setRecoverable((cur) => cur?.filter((r) => r.id !== id) ?? null));
          }}
          onRecoverAll={() => {
            setRecoveryBusy(true);
            void (async () => {
              for (const r of recoverable) await recoverOne(r.id);
            })().finally(() => setRecoveryBusy(false));
          }}
          onDiscardAll={() => {
            void window.paperwright?.recoveryForget(null).then(() => setRecoverable(null));
          }}
        />
      )}
      {activeDoc?.conflict && modal === null && (
        <ConflictDialog
          name={activeDoc.name}
          onCancel={() => store.patch(activeDoc.id, { conflict: false })}
          onSaveAs={() => {
            store.patch(activeDoc.id, { conflict: false });
            void controller.saveAs(activeDoc.id);
          }}
          onOverwrite={() => {
            store.patch(activeDoc.id, { conflict: false });
            void controller.save(activeDoc.id, true);
          }}
        />
      )}
      {modal?.kind === 'close' && (
        <ConfirmCloseDialog
          name={store.get(modal.id)?.name ?? 'This document'}
          onCancel={() => setModal(null)}
          onDiscard={() => {
            const id = modal.id;
            setModal(null);
            void closeNow(id);
          }}
          onSave={() => {
            const id = modal.id;
            setModal(null);
            void controller.save(id).then((saved) => {
              if (saved) return closeNow(id);
            });
          }}
        />
      )}
      <input
        ref={fileInputRef}
        className="pw-file-input"
        type="file"
        accept="application/pdf,.pdf"
        multiple
        hidden
        data-testid="file-input"
        onChange={async (event) => {
          const files = Array.from(event.target.files ?? []);
          event.target.value = '';
          if (files.length > 0) await openInput(await readBrowserFiles(files));
        }}
      />
    </div>
  );
}

/** The label a reader shows for a page (null when the file has no custom labels or the label equals the number). */
function currentPageLabel(ranges: PageLabelRange[], page: number): string | null {
  const sorted = [...ranges].sort((a, b) => a.from - b.from);
  let found: PageLabelRange | null = null;
  for (const r of sorted) if (r.from + 1 <= page) found = r;
  if (!found) return null;
  const label = formatPageLabel(found, page - 1 - found.from);
  return label === String(page) || label === '' ? null : label;
}
