/**
 * modules/bookmarks/bookmarks.js
 *
 * Save, list and remove one user's bookmarks (and their notes).
 * Used by modules/bookmarks/route.js.
 *
 * Table public.user_bookmarks: one row = one user's saved item (or one general note).
 *   module + item_type + item_id : the saved item (item_id is empty only for a general note)
 *   note                         : the user's note (cleaned HTML), may be empty
 *
 * Rules:
 *   - "who" (client + user) ALWAYS comes from the login token (route.js), never from the screen.
 *     So a user only ever sees and changes their OWN rows. Another user of the same
 *     client sees nothing of them.
 *   - An item can be saved only if it exists, belongs to the user's client and is
 *     shown in its tab (bookmarkModules.js showOnlyIf).
 *   - Saving the same item twice keeps one row (and updates the note when one is sent).
 *   - The list reads each item fresh. An item that no longer exists has its bookmark
 *     removed (as the old table did). If an item cannot be READ (database error), nothing is removed.
 *   - The table is locked: only this backend can read it (row level security, no policies).
 */

'use strict';

const sanitizeHtml = require('sanitize-html');
const { BOOKMARK_MODULES, NOTE_MODULE, NOTE_TYPE, moduleOf } = require('./bookmarkModules');

const TABLE = 'user_bookmarks';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NOTE_MAX_CHARS = 20000;        // a note longer than this is refused (not cut)
const SUMMARY_CHARS = 600;           // summary shown on the Bookmarks page
const ITEM_TEXT_MAX = 4000;          // longer text values of the item are cut in the reply
const READ_CHUNK = 100;              // ids per read
const LIST_MAX = 2000;               // bookmarks read per user (newest first)
// columns never sent to the screen (big or internal)
const HIDDEN_COLUMN = /embedding|vector|chat_text|article_text|full_text|raw_/i;

// ── A known problem the screen can show ──────────────────────────────────
class BookmarkError extends Error {
  constructor(httpStatus, code, message) {
    super(message);
    this.name = 'BookmarkError';
    this.httpStatus = httpStatus;
    this.code = code;
  }
}

// ── Database (tests give a fake one) ─────────────────────────────────────
let supabase = null;
function realStore() {
  if (!supabase) {
    const { createClient } = require('@supabase/supabase-js');
    supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY,
      { auth: { persistSession: false, autoRefreshToken: false } });
  }
  const must = ({ data, error }, what) => {
    if (error) { const e = new Error(`${what}: ${error.message}`); e.dbCode = error.code; throw e; }
    return data;
  };
  return {
    async readItems(table, key, ids) {
      return must(await supabase.from(table).select('*').in(key, ids), table) || [];
    },
    async listBookmarks(userId, clientId, module) {
      let q = supabase.from(TABLE).select('*').eq('user_id', userId).eq('client_id', clientId);
      if (module) q = q.eq('module', module);
      return must(await q.order('created_at', { ascending: false }).limit(LIST_MAX), TABLE) || [];
    },
    async findBookmark(userId, clientId, module, itemType, itemId) {
      const rows = must(await supabase.from(TABLE).select('*').eq('user_id', userId).eq('client_id', clientId)
        .eq('module', module).eq('item_type', itemType).eq('item_id', itemId).limit(1), TABLE);
      return (rows && rows[0]) || null;
    },
    async bookmarkById(userId, clientId, id) {
      const rows = must(await supabase.from(TABLE).select('*').eq('id', id).eq('user_id', userId)
        .eq('client_id', clientId).limit(1), TABLE);
      return (rows && rows[0]) || null;
    },
    async insertBookmark(row) {
      return must(await supabase.from(TABLE).insert(row).select('*').single(), TABLE);
    },
    async updateBookmark(userId, clientId, id, changes) {
      return must(await supabase.from(TABLE).update(changes).eq('id', id).eq('user_id', userId)
        .eq('client_id', clientId).select('*').single(), TABLE);
    },
    async deleteBookmarks(userId, clientId, ids) {
      must(await supabase.from(TABLE).delete().eq('user_id', userId).eq('client_id', clientId).in('id', ids), TABLE);
    },
  };
}
let store = null;
/** Tests: a fake store; null = the real database. */
function useBookmarkStore(s) { store = s; }
const db = () => store || realStore();

// ── Small helpers ────────────────────────────────────────────────────────
const valueAt = (row, path) => path.split('.').reduce((v, k) => (v && typeof v === 'object' ? v[k] : undefined), row);
const firstOf = (row, cols) => {
  for (const c of cols || []) {
    const v = valueAt(row, c);
    if (v !== undefined && v !== null && String(v).trim() !== '' && typeof v !== 'object') return String(v).trim();
  }
  return '';
};
const plainText = (html) => sanitizeHtml(String(html || ''), { allowedTags: [], allowedAttributes: {} })
  .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
const cut = (t, n) => (t.length > n ? `${t.slice(0, n).replace(/\s+\S*$/, '')}…` : t);

/** The note as safe HTML (same formatting the Voice of Market editor keeps). '' = no note. */
function cleanNote(html) {
  if (html === undefined || html === null) return '';
  if (typeof html !== 'string') throw new BookmarkError(400, 'BAD_NOTE', 'The note must be text.');
  if (html.length > NOTE_MAX_CHARS) throw new BookmarkError(400, 'NOTE_TOO_LONG', 'The note is too long.');
  const clean = sanitizeHtml(html, {
    allowedTags: ['p', 'br', 'h1', 'h2', 'h3', 'h4', 'strong', 'b', 'em', 'i', 'u', 's', 'ul', 'ol', 'li',
      'a', 'blockquote', 'hr', 'code', 'pre', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'div', 'span'],
    allowedAttributes: { a: ['href', 'target', 'rel'] },
    allowedSchemes: ['http', 'https', 'mailto'],
    transformTags: { a: sanitizeHtml.simpleTransform('a', { target: '_blank', rel: 'noopener noreferrer' }) },
  });
  return plainText(clean) ? clean : '';
}

/** The item as the screen gets it: no big or internal columns, long text cut. */
function itemForScreen(row) {
  const out = {};
  for (const [k, v] of Object.entries(row || {})) {
    if (HIDDEN_COLUMN.test(k)) continue;
    out[k] = typeof v === 'string' && v.length > ITEM_TEXT_MAX ? `${v.slice(0, ITEM_TEXT_MAX)}…` : v;
  }
  return out;
}

function needWho(who) {
  if (!who || !who.clientId || !who.userId) throw new BookmarkError(401, 'LOGIN_NEEDED', 'Please log in again.');
}

function needModule(module, itemType) {
  const mod = moduleOf(module, itemType);
  if (!mod) throw new BookmarkError(400, 'BAD_MODULE', 'This item cannot be bookmarked.');
  return mod;
}

function needItemId(itemId) {
  const id = String(itemId || '').trim();
  if (!UUID.test(id)) throw new BookmarkError(400, 'BAD_ITEM', 'This item cannot be bookmarked.');
  return id;
}

/**
 * Read items of one module by id. Returns Map id -> { row, extra } for items that EXIST
 * (any client: the caller checks the client). Throws when the main table cannot be read.
 */
async function readItems(mod, ids) {
  const found = new Map();
  for (let i = 0; i < ids.length; i += READ_CHUNK) {
    const part = ids.slice(i, i + READ_CHUNK);
    const rows = await db().readItems(mod.table, 'id', part);
    for (const r of rows) if (r && r.id) found.set(String(r.id), { row: r, extra: null });
  }
  if (mod.extra && found.size) {
    const have = [...found.keys()];
    try {
      for (let i = 0; i < have.length; i += READ_CHUNK) {
        const rows = await db().readItems(mod.extra.table, mod.extra.key, have.slice(i, i + READ_CHUNK));
        for (const r of rows) {
          const k = r && r[mod.extra.key] ? String(r[mod.extra.key]) : '';
          if (found.has(k) && !found.get(k).extra) found.get(k).extra = r;
        }
      }
    } catch (e) {
      // extra details only: the bookmarks still show from the main table
      console.warn(`[bookmarks] ${mod.extra.table} not read (${e.message}); showing ${mod.table} only`);
    }
  }
  return found;
}

const belongsTo = (row, clientId) => String(row.client_id || '') === String(clientId);
const shown = (mod, row) => !mod.showOnlyIf || mod.showOnlyIf(row);

/** One bookmark as the screen gets it. */
function toScreen(b, mod, found) {
  const base = {
    id: b.id,
    module: b.module,
    itemType: b.item_type,
    itemId: b.item_id || null,
    note: b.note || '',
    savedAt: b.created_at,
    updatedAt: b.updated_at || b.created_at,
  };
  if (!mod) return { ...base, label: 'General Notes', tab: null, title: plainText(b.note).split(/(?<=[.!?])\s/)[0] || '', summary: '', category: '', impact: '', item: null };
  // the extra row (live view / latest snapshot) adds details, but the item keeps its own id
  const item = { ...found.row, ...(found.extra || {}), id: found.row.id };
  const summary = firstOf(item, mod.summary);
  return {
    ...base,
    label: mod.label,
    tab: mod.tab,
    title: firstOf(item, mod.title),
    summary: cut(mod.module === 'vom' ? plainText(summary) : summary, SUMMARY_CHARS),
    category: firstOf(item, mod.category),
    impact: firstOf(item, mod.impact),
    item: itemForScreen(item),
  };
}

// ── What the routes call ─────────────────────────────────────────────────

/**
 * This user's bookmarks, newest first, each with its item read fresh.
 * module = one module only (optional). idsOnly = only the saved item ids (for the
 * filled bookmark icons in a tab; no item reads).
 */
async function listBookmarks(who, { module, idsOnly } = {}) {
  needWho(who);
  if (module && module !== NOTE_MODULE && !BOOKMARK_MODULES.some((m) => m.module === module)) {
    throw new BookmarkError(400, 'BAD_MODULE', 'Unknown module.');
  }
  const rows = await db().listBookmarks(who.userId, who.clientId, module || null);
  if (idsOnly) {
    return { itemIds: rows.filter((b) => b.item_id).map((b) => ({ module: b.module, itemType: b.item_type, itemId: b.item_id, id: b.id })) };
  }

  const out = new Map();          // bookmark id -> screen row
  const gone = [];                // bookmarks whose item no longer exists
  const groups = new Map();       // module entry -> bookmarks
  for (const b of rows) {
    if (b.module === NOTE_MODULE) { out.set(b.id, toScreen(b, null, null)); continue; }
    const mod = moduleOf(b.module, b.item_type);
    if (!mod) continue;           // a module no longer bookmarkable: kept, not shown
    if (!groups.has(mod)) groups.set(mod, []);
    groups.get(mod).push(b);
  }
  for (const [mod, list] of groups) {
    let found;
    try {
      found = await readItems(mod, [...new Set(list.map((b) => b.item_id))]);
    } catch (e) {
      // cannot read this module now: show nothing of it, delete nothing
      console.warn(`[bookmarks] ${mod.table} not read (${e.message}); its bookmarks are skipped this time`);
      continue;
    }
    for (const b of list) {
      const f = found.get(String(b.item_id));
      if (!f) { gone.push(b.id); continue; }
      if (!belongsTo(f.row, who.clientId) || !shown(mod, f.row)) continue;
      out.set(b.id, toScreen(b, mod, f));
    }
  }
  if (gone.length) {
    try { await db().deleteBookmarks(who.userId, who.clientId, gone); } catch (e) {
      console.warn(`[bookmarks] could not remove ${gone.length} bookmarks of deleted items (${e.message})`);
    }
  }
  return { bookmarks: rows.map((b) => out.get(b.id)).filter(Boolean), removed: gone.length };
}

/** Save an item (or update its note when it is already saved). */
async function saveBookmark(who, { module, itemType, itemId, note } = {}) {
  needWho(who);
  const mod = needModule(module, itemType);
  const id = needItemId(itemId);
  const hasNote = note !== undefined;
  const cleanedNote = hasNote ? cleanNote(note) : '';

  const found = await readItems(mod, [id]);
  const f = found.get(id);
  if (!f || !belongsTo(f.row, who.clientId) || !shown(mod, f.row)) {
    throw new BookmarkError(404, 'ITEM_NOT_FOUND', 'This item was not found. Please refresh the page.');
  }

  let row = await db().findBookmark(who.userId, who.clientId, mod.module, mod.itemType, id);
  if (!row) {
    try {
      row = await db().insertBookmark({
        client_id: who.clientId, user_id: who.userId, module: mod.module, item_type: mod.itemType,
        item_id: id, note: cleanedNote || null,
      });
      return { bookmark: toScreen(row, mod, f), created: true };
    } catch (e) {
      if (e.dbCode !== '23505') throw e;             // saved at the same moment (two clicks): use that row
      row = await db().findBookmark(who.userId, who.clientId, mod.module, mod.itemType, id);
      if (!row) throw e;
    }
  }
  if (hasNote) {
    row = await db().updateBookmark(who.userId, who.clientId, row.id, { note: cleanedNote || null, updated_at: new Date().toISOString() });
  }
  return { bookmark: toScreen(row, mod, f), created: false };
}

/** A new general note (Bookmarks page "Add Note"). */
async function addNote(who, { note } = {}) {
  needWho(who);
  const cleaned = cleanNote(note);
  if (!cleaned) throw new BookmarkError(400, 'EMPTY_NOTE', 'The note is empty.');
  const row = await db().insertBookmark({
    client_id: who.clientId, user_id: who.userId, module: NOTE_MODULE, item_type: NOTE_TYPE, item_id: null, note: cleaned,
  });
  return { bookmark: toScreen(row, null, null) };
}

/**
 * Change the note of one of the user's bookmarks. An empty note removes the note;
 * for a general note it removes the whole note.
 */
async function setNote(who, bookmarkId, { note } = {}) {
  needWho(who);
  if (!UUID.test(String(bookmarkId || ''))) throw new BookmarkError(400, 'BAD_ID', 'Bookmark not found.');
  const row = await db().bookmarkById(who.userId, who.clientId, bookmarkId);
  if (!row) throw new BookmarkError(404, 'NOT_FOUND', 'Bookmark not found.');
  const cleaned = cleanNote(note);
  if (row.module === NOTE_MODULE && !cleaned) {
    await db().deleteBookmarks(who.userId, who.clientId, [row.id]);
    return { removed: true };
  }
  const updated = await db().updateBookmark(who.userId, who.clientId, row.id, { note: cleaned || null, updated_at: new Date().toISOString() });
  if (row.module === NOTE_MODULE) return { bookmark: toScreen(updated, null, null) };
  return { bookmark: { id: updated.id, module: updated.module, itemType: updated.item_type, itemId: updated.item_id, note: updated.note || '' } };
}

/** Remove one of the user's bookmarks by its id (the Bookmarks page). */
async function removeBookmark(who, bookmarkId) {
  needWho(who);
  if (!UUID.test(String(bookmarkId || ''))) throw new BookmarkError(400, 'BAD_ID', 'Bookmark not found.');
  const row = await db().bookmarkById(who.userId, who.clientId, bookmarkId);
  if (!row) return { removed: false };
  await db().deleteBookmarks(who.userId, who.clientId, [row.id]);
  return { removed: true };
}

/** Remove the user's bookmark of one item (the bookmark icon in a tab). */
async function removeBookmarkOfItem(who, { module, itemType, itemId } = {}) {
  needWho(who);
  const mod = needModule(module, itemType);
  const id = needItemId(itemId);
  const row = await db().findBookmark(who.userId, who.clientId, mod.module, mod.itemType, id);
  if (!row) return { removed: false };
  await db().deleteBookmarks(who.userId, who.clientId, [row.id]);
  return { removed: true };
}

/** The modules the Bookmarks page can show (filters, labels, tabs). */
function bookmarkModules() {
  return BOOKMARK_MODULES.map((m) => ({ module: m.module, itemType: m.itemType, label: m.label, tab: m.tab }));
}

module.exports = {
  listBookmarks, saveBookmark, addNote, setNote, removeBookmark, removeBookmarkOfItem, bookmarkModules,
  BookmarkError, useBookmarkStore, cleanNote, TABLE,
};
