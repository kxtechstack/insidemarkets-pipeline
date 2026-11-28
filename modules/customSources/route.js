/**
 * modules/customSources/route.js
 *
 * In server.js (before app.listen):
 *   const { registerCustomSourcesRoute } = require('./modules/customSources/route');
 *   registerCustomSourcesRoute(app);
 *
 * POST /custom-source/run/:sourceId
 *   The same address the admin console already calls (Run now / Retry).
 *   Answers straight away with { status: 'started' } and reads the source in
 *   the background. The admin console then watches last_run_at on the source
 *   row, which reportRun.js sets when the run ends.
 *   Needs an admin login only when .env CS_REQUIRE_ADMIN_LOGIN=on.
 *   400 = not a valid source id, 404 = no such source,
 *   409 = this source is already running or being deleted
 *
 * DELETE /custom-source/:sourceId
 *   Removes one source everywhere (search data, saved text, file, row).
 *   Always needs an admin login (Authorization: Bearer <token>).
 *   200 { deleted: true, rowFound, notes }, 400, 401, 403, 409, 500
 *
 * DELETE /custom-source/client/:clientId
 *   Removes every source of one client (call it BEFORE deleting the client).
 *   Always needs an admin login.
 *   200 { deleted: true, sources, files, notes }, 400, 401, 403, 409, 500
 *
 * POST /custom-source/open/:sourceId
 *   The dashboard (a click on a document source in the chat). Needs the
 *   dashboard login (the same check as the chat: the client comes from the
 *   login). 200 { url } (a website or link) or { path } (an uploaded file:
 *   open API address + path), 400 (a typed note), 401, 403, 404
 *
 * GET /custom-source/file/:ticket
 *   The uploaded file of a ticket from /open (works for 10 minutes).
 *   A PDF shows in the browser, other files download. 404 when expired.
 */

const { createClient } = require('@supabase/supabase-js');
const { runSource, isRunning } = require('./runSource');
const { deleteSource, deleteClientSources, isDeleting } = require('./deleteSource');
const { adminOrStop } = require('./adminAccess');
const { openSource, readTicketFile } = require('./openSource');
const { whoIsAsking } = require('../dynamicRag/chatAccess');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

let sharedDb = null;
function defaultDb() {
  if (!sharedDb) sharedDb = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
  return sharedDb;
}

// Tests: fake steps ({ db, runSource, deleteSource, deleteClientSources }); null = the real ones
let fakes = null;
function useRouteFakes(f) { fakes = f; }
const pick = (name, real) => (fakes && fakes[name]) || real;

const sendError = (res, e) => res.status(e.status || 500).json({ error: e.message });

function registerCustomSourcesRoute(app) {
  app.post('/custom-source/run/:sourceId', async (req, res) => {
    const { sourceId } = req.params;
    if (!UUID.test(String(sourceId))) return res.status(400).json({ error: 'Not a valid source id' });
    const who = await adminOrStop(req, res, { always: false });
    if (!who.ok) return undefined;
    if (isRunning(sourceId)) return res.status(409).json({ error: 'This source is already running' });
    if (isDeleting(sourceId)) return res.status(409).json({ error: 'This source is being deleted' });

    try {
      const { data, error } = await ((fakes && fakes.db) || defaultDb()).schema('admin').from('custom_data_sources')
        .select('id').eq('id', sourceId).maybeSingle();
      if (error) return res.status(500).json({ error: `Could not read the source: ${error.message}` });
      if (!data) return res.status(404).json({ error: 'Custom data source not found' });
    } catch (e) {
      return res.status(500).json({ error: e.message });
    }

    res.json({ status: 'started', sourceId });

    // In the background. runSource always reports, also when it fails.
    pick('runSource', runSource)(sourceId).catch((e) => console.error(`[CustomSources] Background run of ${sourceId} broke:`, e));
    return undefined;
  });

  // 29 Nov: open a client document from the chat's sources
  app.post('/custom-source/open/:sourceId', async (req, res) => {
    let who;
    try {
      who = await pick('whoIsAsking', whoIsAsking)(req);
    } catch (e) {
      return res.status(e.httpStatus || 401).json({ error: e.message, code: e.code || null });
    }
    try {
      return res.json(await pick('openSource', openSource)({ sourceId: req.params.sourceId, clientId: who.clientId }));
    } catch (e) {
      return sendError(res, e);
    }
  });

  app.get('/custom-source/file/:ticket', async (req, res) => {
    try {
      const f = await pick('readTicketFile', readTicketFile)(req.params.ticket);
      res.setHeader('Content-Type', f.contentType);
      res.setHeader('Content-Disposition', `${f.inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(f.fileName)}`);
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      return res.send(f.bytes);
    } catch (e) {
      return res.status(e.status || 500).type('text/plain').send(e.message);
    }
  });

  // (before "/:sourceId", so "client" is never read as a source id)
  app.delete('/custom-source/client/:clientId', async (req, res) => {
    const who = await adminOrStop(req, res);
    if (!who.ok) return undefined;
    try {
      const out = await pick('deleteClientSources', deleteClientSources)(req.params.clientId);
      console.log(`[CustomSources] Client sources deleted by ${who.email}`);
      return res.json(out);
    } catch (e) {
      return sendError(res, e);
    }
  });

  app.delete('/custom-source/:sourceId', async (req, res) => {
    const who = await adminOrStop(req, res);
    if (!who.ok) return undefined;
    try {
      const out = await pick('deleteSource', deleteSource)(req.params.sourceId);
      console.log(`[CustomSources] Source ${req.params.sourceId} deleted by ${who.email}`);
      return res.json(out);
    } catch (e) {
      return sendError(res, e);
    }
  });
}

module.exports = { registerCustomSourcesRoute, useRouteFakes };
