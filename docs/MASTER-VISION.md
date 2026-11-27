# PAPERWRIGHT — PERMANENT MASTER VISION AND END-GAME SPECIFICATION

## CRITICAL: THIS DOCUMENT DEFINES THE ENTIRE PROJECT

You are developing **Paperwright**, an independent, professional-grade, fully offline desktop PDF editor.

This document is the authoritative product specification.

Save its complete contents as:

`docs/MASTER-VISION.md`

Commit it to the reconstruction repository and push it to:

`https://github.com/sen732/paperwright.git`

Do not summarize, shorten, or discard these requirements.

The original Paperwright implementation and its Git history were lost when the previous development environment disappeared.

A new reconstruction repository has been initialized, with commit `c47edfc`.

The previous implementation reportedly reached 11 development milestones and 149 passing automated tests. These are historical reports, not verified results for the reconstruction.

**Do not fabricate recovered history or reuse old test results.**

---

# 1. THE ULTIMATE END GAME

Build a complete, professional-grade, independently developed alternative to Adobe Acrobat Pro.

I do not want a basic PDF reader with additional buttons.

I do not want a second-rate imitation.

I do not want a polished interface hiding incomplete functionality.

I want an application capable of handling serious professional PDF editing workloads.

Paperwright must be:

- Completely free for everyone.
- Fully functional offline.
- Available without subscriptions.
- Free from premium feature restrictions.
- Free from mandatory accounts.
- Free from advertisements.
- Privacy-focused, processing documents locally.
- Professional in appearance and usability.
- Secure, reliable, and maintainable.
- Designed primarily for Windows 10 and Windows 11.
- Legally redistributable.
- Thoroughly tested against realistic documents.

Our objective is functional parity with major Adobe Acrobat Pro capabilities wherever technically and legally feasible, using independently developed implementations.

Do not copy Adobe proprietary code, logos, icons, or protected assets.

When exact compatibility is impossible, document the limitation and implement the strongest technically sound alternative.

Never claim unsupported functionality works.

---

# 2. FULL PDF CONTENT EDITING

Implement:

- Selecting existing PDF text.
- Editing and replacing existing text.
- Deleting existing text.
- Changing fonts, font size, color, and styling.
- Bold, italic, underline, and alignment.
- Character and line spacing.
- Editing rotated text.
- Unicode text editing.
- Search and replace.
- Adding new text.
- Moving and resizing text objects.
- Inserting images.
- Selecting existing images.
- Replacing, cropping, resizing, rotating, moving, and deleting images.
- Adding and editing vector shapes.
- Editing hyperlinks.
- Preserving surrounding content.
- Undo and redo.
- Saving changes into actual PDF content.

Do not misrepresent white-rectangle overlays as genuine editing of underlying text.

For complex font encodings, unsupported layouts, or other PDF limitations, detect and report unsupported operations rather than corrupting the file.

---

# 3. COMPLETE PAGE MANAGEMENT

Implement:

- Insert pages.
- Delete pages.
- Duplicate pages.
- Replace pages.
- Extract pages.
- Reorder pages using drag and drop.
- Merge PDFs.
- Split PDFs.
- Rotate pages.
- Crop pages.
- Resize pages.
- Change page orientation.
- Insert blank pages.
- Copy pages between documents.
- Headers and footers.
- Page numbering.
- Custom page labels.
- Backgrounds.
- Bookmarks and named destinations.
- Internal and external links.

All operations must preserve PDF validity and unrelated content.

---

# 4. ANNOTATIONS AND REVIEW

Implement:

- Highlight.
- Underline.
- Strikethrough.
- Squiggly underline.
- Sticky notes.
- Text boxes.
- Callouts.
- Freehand drawing.
- Lines and arrows.
- Rectangles and ellipses.
- Custom stamps.
- Annotation colors and opacity.
- Annotation editing.
- Annotation removal.
- Annotation flattening.
- Comment lists.
- Annotation import/export.
- PDF comparison.
- Text and visual difference detection.

Annotations must remain compatible with standard PDF readers wherever technically possible.

---

# 5. WATERMARK DETECTION AND REMOVAL

Implement:

- Text watermarks.
- Image watermarks.
- Transparent watermarks.
- Rotated watermarks.
- Watermark object detection.
- Bounding-box identification.
- Opacity analysis.
- Manual selection.
- Single-page removal.
- Document-wide removal.
- Batch watermark removal.
- Before-and-after previews.
- Saving without overwriting originals.

Remove real underlying watermark objects where supported.

Do not use white overlays as a substitute for actual removal.

Distinguish separate watermark objects from content flattened into an image.

For flattened watermarks, provide appropriate image-cleanup techniques where feasible and explain reconstruction limitations.

---

# 6. PERMANENT PDF REDACTION

Implement:

- Text redaction.
- Image redaction.
- Area-based redaction.
- Search-based redaction.
- Batch redaction.
- Redaction previews.
- Permanent removal of sensitive content.
- Hidden-data inspection.
- Metadata sanitization.
- Secure redacted PDF export.

Test that redacted information cannot be recovered through text extraction, copying, searching, image extraction, hidden PDF objects, or subsequent OCR.

Redaction must modify underlying information, not merely hide it visually.

---

# 7. PROFESSIONAL PDF FORMS

Implement:

- Fill existing PDF forms.
- Create form fields.
- Edit form properties.
- Text fields.
- Multiline fields.
- Checkboxes.
- Radio buttons.
- Dropdowns.
- List boxes.
- Signature fields.
- Required fields.
- Read-only fields.
- Default values.
- Formatting and validation.
- Calculated fields.
- Tab-order configuration.
- Form appearance customization.
- Import and export form data.
- Flatten completed forms.

Support AcroForm extensively.

Investigate XFA support and document the actual compatibility level.

Never execute untrusted PDF scripts without appropriate isolation.

---

# 8. OFFLINE OCR AND SCANNED DOCUMENT PROCESSING

Implement:

- OCR on scanned PDFs.
- Image-to-text recognition.
- Searchable PDF creation.
- Accurate invisible text layers.
- Multiple language support.
- OCR language selection.
- Single-page OCR.
- Batch OCR.
- OCR confidence reporting.
- Text extraction.
- OCR previews.
- Rotation correction.
- CropBox coordinate handling.
- Noise-only page detection.
- Deskew.
- Denoise.
- Despeckle.
- Contrast improvement.
- Background cleanup.
- Scan-edge detection.

Preserve original page appearance when requested.

Avoid adding garbage OCR text to photographs.

Ensure OCR does not reintroduce information that was permanently redacted.

Use local OCR engines only.

---

# 9. PDF CONVERSION

Support conversion to PDF from:

- DOCX and DOC.
- XLSX and XLS.
- PPTX and PPT.
- TXT.
- HTML.
- CSV.
- ODF formats.
- JPG, PNG, TIFF, WebP, GIF, and BMP.

Support conversion from PDF to:

- DOCX.
- XLSX.
- PPTX.
- TXT.
- HTML where reliable.
- JPG.
- PNG.
- TIFF where supported.
- Searchable PDF.

Implement:

- Batch conversion.
- Page selection.
- DPI settings.
- Quality settings.
- Progress reporting.
- Cancellation.
- Timeout handling.
- Layout preservation.
- Table recognition.
- Image preservation.
- Safe handling of malformed files.

Validate converted output in independent applications where possible.

Do not promise perfect conversion fidelity for every PDF.

---

# 10. COMPRESSION AND OPTIMIZATION

Implement:

- Lossless PDF optimization.
- Image recompression.
- Image downsampling.
- Compression presets.
- Resolution settings.
- File-size comparison.
- Preservation of readable text.
- Safe fallback when compression fails.
- Batch compression.

Never silently degrade document quality.

---

# 11. PDF SECURITY AND DIGITAL SIGNATURES

Implement:

- Password protection.
- Encryption.
- Decryption with valid authorization.
- PDF permission settings.
- Metadata sanitization.
- Secure export.
- PDF integrity inspection.
- Cryptographic digital signatures.
- Signature fields.
- Visible signatures.
- Certificate import.
- P12/PFX support.
- Certificate-chain validation.
- Multiple signatures.
- Incremental signing.
- Trusted certificate management.
- Signature verification.
- Signature timestamps where supported.
- PAdES compatibility where feasible.

Clearly distinguish a cryptographically valid signature from a trusted one.

Warn users before edits that invalidate existing signatures.

Never store private keys or decrypted sensitive documents insecurely.

---

# 12. PDF ACCESSIBILITY

Implement:

- Accessibility inspection.
- Tagged PDF support.
- Logical reading-order inspection.
- Reading-order editing.
- Image alternative text.
- Heading and paragraph tags.
- List and table tags.
- Document language.
- Accessible form fields.
- Accessibility reports.
- Keyboard navigation.
- Screen-reader compatibility where practicable.
- PDF/UA assessment.

Do not claim formal accessibility standards compliance without passing suitable independent validation.

---

# 13. ARCHIVAL AND PRINT PRODUCTION

Implement where technically feasible:

- PDF/A creation.
- PDF/A validation.
- PDF/X support.
- Preflight checks.
- Font embedding inspection.
- Missing-font detection.
- Color-space inspection.
- CMYK inspection.
- ICC profiles.
- Spot-color inspection.
- Overprint inspection.
- Transparency analysis.
- MediaBox, CropBox, TrimBox, BleedBox, and ArtBox editing.
- Crop marks.
- Registration marks.
- Bleed configuration.
- Print output preview.
- Print-quality inspection.

Use appropriate independent validators for standards claims.

Never label a PDF as compliant solely because it was successfully exported.

---

# 14. ADVANCED PROFESSIONAL CAPABILITIES

Implement:

- Advanced bookmarks.
- Bates numbering.
- Custom stamps.
- Embedded file attachments.
- Attachment extraction.
- PDF portfolio support where feasible.
- Search across multiple PDFs.
- Regex and filtered search.
- Local document indexing.
- PDF repair and recovery.
- Measurement tools.
- Distance, area, and perimeter measurement.
- Scale calibration.
- Document sanitization.
- Hidden-content inspection.
- Advanced batch automation.
- Custom processing workflows.
- Local processing queues.

Every feature must have a real engine implementation and a functional user interface.

---

# 15. PROFESSIONAL DESKTOP USER INTERFACE

Build an original modern desktop interface.

Use:

- Electron.
- React.
- TypeScript.
- A consistent reusable design system.

Design requirements:

- Modern, minimalist, professional appearance.
- Dark charcoal theme with blue accents by default.
- Light theme.
- System theme.
- Custom accent colors.
- Custom color picker.
- Top grouped toolbar.
- Left document navigation sidebar.
- Central PDF workspace.
- Right contextual tools sidebar.
- Collapsible and resizable panels.
- Multiple document tabs.
- Drag-and-drop opening.
- Recent documents.
- Page thumbnails.
- Bookmarks.
- Search.
- Contextual property controls.
- Undo and redo.
- Keyboard shortcuts.
- Accessible tooltips.
- Progress indicators.
- Cancel controls.
- Autosave and recovery.
- High-contrast support.
- Adjustable interface scaling.
- Responsive layouts.
- Smooth page rendering.

Do not copy Adobe's proprietary visual identity.

Do not create nonfunctional tools or decorative buttons.

The UI must connect to the actual PDF engine.

---

# 16. SOFTWARE ARCHITECTURE

Use a secure, modular architecture.

Separate:

1. Electron main process.
2. React renderer.
3. Preload and IPC bridge.
4. PDF rendering engine.
5. PDF editing engine.
6. OCR engine.
7. Conversion engine.
8. Security engine.
9. Form engine.
10. Worker process manager.
11. Local settings and recovery system.
12. Testing utilities.

Use workers or isolated processes for heavy operations.

Support:

- Cancellation.
- Progress updates.
- Memory management.
- Worker crash recovery.
- Timeouts.
- Process-tree cleanup.
- Reliable file operations.
- IPC validation.
- Secure Electron configuration.

Prefer official type definitions.

Avoid unnecessary paid dependencies.

Keep all runtime document processing local.

---

# 17. TESTING AND QUALITY REQUIREMENTS

A feature is not complete merely because its source code compiles.

Require:

- Unit tests.
- Integration tests.
- PDF output verification.
- Save-and-reopen testing.
- Independent PDF parser validation.
- UI interaction testing.
- Real Electron testing.
- Windows compatibility testing.
- Real-world document testing.
- Large-file performance testing.
- Cancellation and failure testing.
- Memory leak testing.
- Security testing.
- Accessibility testing.
- Regression testing.

For each feature, record:

- Implementation status.
- Engine test status.
- UI test status.
- Real-document verification.
- Platform verification.
- Known limitations.

Use statuses:

- Verified.
- Implemented but unverified.
- Partially implemented.
- Unsupported.
- Blocked.

Do not reuse the original project's 149 tests as reconstructed test results.

---

# 18. COPYRIGHT AND OPEN-SOURCE LICENSE COMPLIANCE

Before public release, perform a comprehensive software copyright and licensing audit.

Inspect:

- Direct dependencies.
- Transitive dependencies.
- Bundled executables.
- OCR language data.
- Fonts.
- Icons.
- Electron and Chromium.
- PDF processing engines.
- Image-processing libraries.
- Conversion utilities.

Verify exact versions and redistribution requirements.

Pay particular attention to:

- MIT.
- Apache-2.0.
- MPL.
- LGPL.
- GPL.
- AGPL.
- PyMuPDF licensing.

Create:

- LICENSE.
- THIRD-PARTY-LICENSES.txt.
- NOTICE.txt where required.
- docs/LEGAL-COMPLIANCE.md.
- Dependency inventory.

Do not silently replace problematic libraries.

Do not claim legal clearance without verifying the final distribution package.

---

# 19. PERMANENT GITHUB BACKUP POLICY

GitHub repository:

`https://github.com/sen732/paperwright.git`

Never allow the only copy of Paperwright to exist inside a temporary Claude workspace.

For every development checkpoint:

1. Run tests.
2. Verify the source code.
3. Create a Git commit.
4. Push it to GitHub.
5. Verify the remote commit hash.
6. Verify important tags.
7. Preserve a recoverable backup.
8. Update development documentation.

Never force-push or overwrite existing Git history without explicit approval.

Stop substantial development if external backup verification fails.

At the beginning of every development session, read this document and the current project status.

---

# 20. DEVELOPMENT ROADMAP

Follow a staged development process.

**Phase 0:** Persistent GitHub backup and master specification.

**Phase 1:** Application architecture and PDF rendering.

**Phase 2:** Page management and content editing.

**Phase 3:** Watermark removal and permanent redaction.

**Phase 4:** PDF security and signatures.

**Phase 5:** OCR and scanned document processing.

**Phase 6:** Conversion, compression, and comparison.

**Phase 7:** Professional desktop UI and design system.

**Phase 8:** Advanced Acrobat-class functionality.

**Phase 9:** Real-document testing, integration, and performance.

**Phase 10:** Windows installation, licensing audit, final validation, and release.

Add independently verified sub-checkpoints where needed.

Do not rush the release to meet an arbitrary milestone count.

---

# 21. FINAL ACCEPTANCE CRITERIA

Paperwright must not be declared finished until:

- A Windows installer is built.
- A portable edition is available where practical.
- Windows 10 and Windows 11 compatibility has been validated.
- Core PDF editing works on supported documents.
- Existing PDF content can be edited where technically supported.
- Watermark removal is real and validated.
- Permanent redaction reliably destroys sensitive information.
- OCR works offline.
- Conversion output has been validated.
- PDF forms function correctly.
- Digital signatures and security features are verified.
- Professional advanced features meet their advertised behavior.
- The interface is polished and accessible.
- Performance is acceptable on representative large documents.
- No critical security or data-loss defects remain.
- Known limitations are documented.
- Third-party licensing requirements have been reviewed.
- GitHub contains the complete recoverable source code.
- Final release artifacts have passed testing.

Do not claim universal compatibility or complete Acrobat parity without evidence.

Any unresolved essential capability must be classified as a release blocker or explicitly excluded from the advertised feature set with my approval.

---

# 22. REQUIRED DOCUMENTATION

Maintain these documents:

- docs/MASTER-VISION.md
- docs/STATUS.md
- docs/ROADMAP.md
- docs/FEATURE-MATRIX.md
- docs/TESTING.md
- docs/THIRD-PARTY.md
- docs/BACKUP.md
- docs/LEGAL-COMPLIANCE.md before release.

At the beginning of each new session:

1. Read MASTER-VISION.md.
2. Inspect the repository.
3. Read STATUS.md.
4. Read ROADMAP.md.
5. Identify current work.
6. Continue without rebuilding completed components.

---

# FINAL DIRECTIVE

Paperwright's endgame is to become a powerful, secure, comprehensive, professional-grade, completely offline PDF editing application that everyone can use for free.

It must be an independently branded product with genuinely functional tools.

**Do not build a second-rate PDF editor.**

Do not compromise functionality for appearance.

Do not compromise security for convenience.

Do not claim features are verified without evidence.

Do not declare a final release until the application satisfies its documented acceptance criteria.

**IMMEDIATE TASK:**

1. Save this complete document as docs/MASTER-VISION.md.
2. Verify that the reconstruction repository contains commit c47edfc.
3. Commit the master specification without rewriting the existing Git history.
4. Push main to sen732/paperwright.
5. Verify the remote commit.
6. Clone the remote into an independent directory.
7. Verify all files and complete specification contents.
8. Check that no credentials or secrets were uploaded.
9. Report the new commit hash and the results of the remote backup verification.

Do not begin application development until Phase 0 has been successfully completed.