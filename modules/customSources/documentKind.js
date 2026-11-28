/**
 * modules/customSources/documentKind.js
 *
 * What kind of document a custom source is, for the screen:
 * the badge ("PDF", "Website", "Word" ...) and whether a click can open it.
 *
 *   fileType   what fetchSource found in the bytes (pdf, docx, pptx, xlsx,
 *              doc, ppt, xls, html, text); null for pieces saved before 29 Nov
 *   sourceType what the admin console saved (website, pdf, file, text)
 *
 * A typed note has nothing to open. Everything else opens: a website or a
 * link at its address, an uploaded file through the backend.
 */

const KINDS = {
  pdf: 'PDF',
  website: 'Website',
  word: 'Word',
  powerpoint: 'PowerPoint',
  excel: 'Excel',
  note: 'Note',
  document: 'Document',
};

const BY_FILE_TYPE = {
  pdf: 'pdf', docx: 'word', doc: 'word', pptx: 'powerpoint', ppt: 'powerpoint', xlsx: 'excel', xls: 'excel', html: 'website',
};

function documentKind({ fileType = null, sourceType = null } = {}) {
  const type = String(sourceType || '').trim().toLowerCase();
  let kind = BY_FILE_TYPE[String(fileType || '').toLowerCase()] || null;
  if (!kind && type === 'text') kind = 'note';
  if (!kind && String(fileType || '').toLowerCase() === 'text') kind = 'document';
  if (!kind && type === 'website') kind = 'website';
  if (!kind && type === 'pdf') kind = 'pdf';
  if (!kind) kind = 'document';
  return { kind, label: KINDS[kind], canOpen: kind !== 'note' };
}

module.exports = { documentKind, KINDS };
