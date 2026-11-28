/**
 * modules/customSources/openSource.js
 *
 * Opens a client document from the chat's sources (a click on "PDF · NIQ
 * State of Beauty 2026"). The whole document opens (Sneha, 29 Nov: no page).
 *
 * The files sit in a PRIVATE storage bucket, so the browser can never read
 * them directly. Two steps:
 *
 *   1. openSource: the dashboard asks with the user's login (route.js checks
 *      it: the client always comes from the login, never from the request).
 *      The source must belong to that client, else "not found" (we never say
 *      that it exists for another client).
 *        - a website or a link  -> { url } (the address itself)
 *        - an uploaded file     -> { path: "/custom-source/file/<ticket>" }
 *          a ticket is a long random code that works for TICKET_MINUTES
 *          (a PDF viewer reads the file more than once, so not just once)
 *        - a typed note         -> error 400 (nothing to open)
 *   2. readTicketFile: the browser opens that path; the backend reads the
 *      file from storage with its own key and sends it (a PDF shows in the
 *      browser, Word / PowerPoint / Excel download).
 */

const crypto = require('crypto');
const path = require('path');
const { createClient } = require('@supabase/supabase-js');
const { STORAGE_BUCKET } = require('./customSourceConfig');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TICKET_MINUTES = 10;

const CONTENT_TYPES = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  doc: 'application/msword',
  ppt: 'application/vnd.ms-powerpoint',
  xls: 'application/vnd.ms-excel',
  txt: 'text/plain; charset=utf-8',
  html: 'text/html; charset=utf-8',
};

class OpenError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

let sharedDb = null;
const dbOf = (deps) => deps.db || (sharedDb = sharedDb || createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY));

// ticket -> { sourceId, clientId, storagePath, fileName, ext, until }
const tickets = new Map();
function dropOldTickets(now) {
  for (const [k, t] of tickets) if (t.until <= now) tickets.delete(k);
}

const extOf = (p) => path.extname(String(p || '')).slice(1).toLowerCase();
const safeName = (name, ext) => {
  const base = String(name || 'document').replace(/[^\p{L}\p{N} ._-]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 100) || 'document';
  return ext && !base.toLowerCase().endsWith(`.${ext}`) ? `${base}.${ext}` : base;
};

/**
 * @param {{ sourceId, clientId }} args  clientId from the login
 * @returns {{ url } | { path }}
 * @throws OpenError (400 / 404 / 500)
 */
async function openSource({ sourceId, clientId }, deps = {}) {
  if (!UUID.test(String(sourceId || ''))) throw new OpenError(400, 'Not a valid document id');
  if (!clientId) throw new OpenError(401, 'Please log in again.');
  const db = dbOf(deps);
  const { data: row, error } = await db.schema('admin').from('custom_data_sources')
    .select('id, client_id, source_name, source_type, url_or_path, storage_path').eq('id', sourceId).maybeSingle();
  if (error) throw new OpenError(500, `The document could not be read: ${error.message}`);
  // another client's source = "not found" (never "not yours")
  if (!row || String(row.client_id) !== String(clientId)) throw new OpenError(404, 'This document could not be found. It may have been deleted.');

  const storagePath = String(row.storage_path || '').replace(/^\/+/, '');
  if (storagePath) {
    const ext = extOf(storagePath);
    const now = Date.now();
    dropOldTickets(now);
    const ticket = crypto.randomBytes(24).toString('base64url');
    tickets.set(ticket, { sourceId: row.id, clientId: String(row.client_id), storagePath, fileName: safeName(row.source_name, ext), ext, until: now + TICKET_MINUTES * 60000 });
    return { path: `/custom-source/file/${ticket}` };
  }

  const link = String(row.url_or_path || '').trim();
  if (link) {
    let url;
    try { url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(link) ? link : `https://${link}`); } catch (e) { url = null; }
    if (!url || !['http:', 'https:'].includes(url.protocol)) throw new OpenError(400, 'This document has no link that can be opened.');
    return { url: url.toString() };
  }
  throw new OpenError(400, 'This is a typed note: there is no file or link to open.');
}

/**
 * The file of a ticket (route GET /custom-source/file/:ticket).
 * @returns {{ bytes: Buffer, contentType, fileName, inline }}
 * @throws OpenError 404 (unknown or old ticket, file gone) / 500
 */
async function readTicketFile(ticket, deps = {}) {
  const now = Date.now();
  dropOldTickets(now);
  const t = tickets.get(String(ticket || ''));
  if (!t) throw new OpenError(404, 'This link has expired. Please click the source in the chat again.');
  const db = dbOf(deps);
  const { data, error } = await db.storage.from(STORAGE_BUCKET).download(t.storagePath);
  if (error || !data) throw new OpenError(404, 'The file was not found in storage. It may have been deleted.');
  const bytes = Buffer.from(await data.arrayBuffer());
  return { bytes, contentType: CONTENT_TYPES[t.ext] || 'application/octet-stream', fileName: t.fileName, inline: t.ext === 'pdf' };
}

module.exports = { openSource, readTicketFile, OpenError, TICKET_MINUTES };
