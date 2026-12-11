/**
 * modules/bookmarks/route.js
 *
 * In server.js (before app.listen):
 *   const { registerBookmarksRoute } = require('./modules/bookmarks/route');
 *   registerBookmarksRoute(app);
 *
 * Client dashboard (every address needs the login token: Authorization: Bearer <token>).
 * The client and user come ONLY from the token (same check as the DI chat), never from the screen.
 *
 *  GET    /bookmarks/modules                  what can be bookmarked: [{ module, itemType, label, tab }]
 *  GET    /bookmarks                          this user's bookmarks and general notes, newest first
 *                                             ?module=policy        one module only
 *                                             ?idsOnly=1            only { itemIds: [{module, itemType, itemId, id}] } (for the icons in a tab)
 *  POST   /bookmarks                          body { module, itemType?, itemId, note? }: save an item (again = same row; note updated when sent)
 *  DELETE /bookmarks/item                     body or query { module, itemType?, itemId }: remove the bookmark of that item (icon in a tab)
 *  DELETE /bookmarks/:id                      remove one bookmark (Bookmarks page)
 *  PUT    /bookmarks/:id/note                 body { note }: change the note ('' removes it; a general note is then removed)
 *  POST   /bookmarks/notes                    body { note }: a new general note
 *
 * Reply: { ok: true, ... } or { ok: false, code, error } with 400 / 401 / 403 / 404 / 500.
 */

'use strict';

const { whoIsAsking } = require('../dynamicRag/chatAccess');   // the login token -> client + user (shared, not changed)
const {
  listBookmarks, saveBookmark, addNote, setNote, removeBookmark, removeBookmarkOfItem, bookmarkModules, BookmarkError,
} = require('./bookmarks');

// Runs a route: who is asking first, then the job. Known problems go back as they are.
function handle(job) {
  return async (req, res) => {
    try {
      const who = await whoIsAsking(req);
      const result = await job(who, req);
      return res.json({ ok: true, ...result });
    } catch (err) {
      if (err && (err.name === 'ChatError' || err instanceof BookmarkError)) {
        return res.status(err.httpStatus).json({ ok: false, code: err.code, error: err.message });
      }
      console.error('[bookmarks] failed:', err && err.message);
      return res.status(500).json({ ok: false, code: 'SERVER_ERROR', error: 'Something went wrong. Please try again.' });
    }
  };
}

const inputOf = (req) => ({ ...(req.query || {}), ...(req.body || {}) });
const yes = (v) => ['1', 'true', 'yes'].includes(String(v || '').toLowerCase());

function registerBookmarksRoute(app) {
  app.get('/bookmarks/modules', handle(async () => ({ modules: bookmarkModules() })));

  app.get('/bookmarks', handle(async (who, req) => listBookmarks(who, {
    module: req.query.module ? String(req.query.module) : null,
    idsOnly: yes(req.query.idsOnly),
  })));

  app.post('/bookmarks', handle(async (who, req) => {
    const b = req.body || {};
    return saveBookmark(who, { module: b.module, itemType: b.itemType, itemId: b.itemId, note: b.note });
  }));

  app.post('/bookmarks/notes', handle(async (who, req) => addNote(who, { note: (req.body || {}).note })));

  // before /bookmarks/:id, so "item" is not taken as an id
  app.delete('/bookmarks/item', handle(async (who, req) => {
    const b = inputOf(req);
    return removeBookmarkOfItem(who, { module: b.module, itemType: b.itemType, itemId: b.itemId });
  }));

  app.delete('/bookmarks/:id', handle(async (who, req) => removeBookmark(who, req.params.id)));

  app.put('/bookmarks/:id/note', handle(async (who, req) => setNote(who, req.params.id, { note: (req.body || {}).note })));

  console.log('[Bookmarks] /bookmarks routes ready');
}

module.exports = { registerBookmarksRoute };
