// Indexes local tab files (converted Songsterr .gp files and user-configured folders)
// so TabPlayer can search and open them offline without external requests.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const OPENABLE_TAB_RE = /\.(gp|gpx|gp3|gp4|gp5|gp6|gp7|gp8|musicxml|mxl|xml|cap|atex|tex)$/i;
const SKIP_DIRS = new Set(['node_modules', '.git', '.svn', '.hg', '__pycache__', '$recycle.bin', 'system volume information']);
const MAX_DEPTH = 6;
const MAX_FILES = 5000;
const STALE_MS = 15_000;

const normPath = p => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
const fileId = fullPath => crypto.createHash('sha256').update(normPath(fullPath)).digest('hex').slice(0, 16);

/** Best-effort title and artist guess from a tab filename when score metadata is missing. */
export function parseFileNameMeta(fileName) {
  const stem = String(fileName || '').replace(/\.[^.]+$/, '').replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
  if (!stem) return { title: 'Untitled', artist: '' };
  const sep = stem.match(/^(.+?)\s+[-–—]\s+(.+)$/);
  if (sep && !/^\d+$/.test(sep[1].trim())) {
    return { artist: sep[1].trim(), title: sep[2].trim() };
  }
  return { title: stem, artist: '' };
}

/** Reads embedded title/artist/track count from a tab file using alphaTab, falling back to the filename. */
export function readTabMeta(filePath, alphaTab) {
  const fileName = path.basename(filePath);
  const fallback = parseFileNameMeta(fileName);
  if (!alphaTab) return { ...fallback, trackCount: null };
  try {
    const buf = fs.readFileSync(filePath);
    const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    const score = alphaTab.importer.ScoreLoader.loadScoreFromBytes(bytes, new alphaTab.Settings());
    const title = (score.title || '').trim();
    const artist = (score.artist || '').trim();
    const trackCount = score.tracks?.length || null;
    return {
      title: title || fallback.title,
      artist: artist || (title ? '' : fallback.artist),
      trackCount,
    };
  } catch {
    return { ...fallback, trackCount: null };
  }
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(file, data) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(data, null, 2));
  } catch {
    // Non-fatal: search still works in memory if disk cache cannot be written.
  }
}

function walkTabs(rootDir, out, { maxDepth = MAX_DEPTH, maxFiles = MAX_FILES } = {}) {
  const stack = [{ dir: rootDir, depth: 0 }];
  while (stack.length && out.length < maxFiles) {
    const { dir, depth } = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (out.length >= maxFiles) break;
      if (ent.name.startsWith('.') || SKIP_DIRS.has(ent.name.toLowerCase())) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (depth < maxDepth) stack.push({ dir: full, depth: depth + 1 });
      } else if (ent.isFile() && OPENABLE_TAB_RE.test(ent.name)) {
        out.push(full);
      }
    }
  }
}

/** Scores a song entry against lowercase search terms. Returns 0 if any term does not match. */
export function matchScore(entry, terms) {
  const title = (entry.title || '').toLowerCase();
  const artist = (entry.artist || '').toLowerCase();
  const file = (entry.fileName || '').toLowerCase();
  const rel = (entry.relPath || '').toLowerCase();
  const hay = `${title} ${artist} ${file} ${rel}`;
  let score = 0;
  for (const t of terms) {
    if (!hay.includes(t)) return 0;
    if (title === t || artist === t) score += 20;
    else if (title.startsWith(t) || artist.startsWith(t)) score += 12;
    else if (title.includes(t) || artist.includes(t)) score += 8;
    else score += 3;
  }
  const full = terms.join(' ');
  if (title === full) score += 30;
  else if (title.startsWith(full) || `${artist} ${title}`.startsWith(full)) score += 15;
  return score;
}

export class LocalTabIndex {
  constructor({ convertedDir, configDir, alphaTab = null } = {}) {
    this.convertedDir = convertedDir ? path.resolve(convertedDir) : null;
    this.configDir = configDir ? path.resolve(configDir) : null;
    this.alphaTab = alphaTab;
    this.foldersFile = this.configDir ? path.join(this.configDir, 'local-folders.json') : null;
    this.cacheFile = this.configDir ? path.join(this.configDir, 'local-index.json') : null;
    this.folders = this._loadFolders();
    this.metaCache = this._loadCache();
    this.byId = new Map();
    this.entries = [];
    this.folderCounts = new Map();
    this.convertedCount = 0;
    this.lastScanAt = 0;
  }

  _loadFolders() {
    if (!this.foldersFile) return [];
    const data = readJson(this.foldersFile, { folders: [] });
    const list = Array.isArray(data?.folders) ? data.folders : [];
    const seen = new Set();
    const out = [];
    for (const raw of list) {
      if (typeof raw !== 'string' || !raw.trim()) continue;
      const resolved = path.resolve(raw.trim());
      const key = normPath(resolved);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(resolved);
    }
    return out;
  }

  _saveFolders() {
    if (this.foldersFile) writeJson(this.foldersFile, { folders: this.folders });
  }

  _loadCache() {
    if (!this.cacheFile) return {};
    const data = readJson(this.cacheFile, {});
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  }

  _saveCache(nextCache) {
    this.metaCache = nextCache;
    if (this.cacheFile) writeJson(this.cacheFile, nextCache);
  }

  invalidate() {
    this.lastScanAt = 0;
  }

  addFolder(folderPath) {
    const raw = String(folderPath ?? '').trim();
    if (!raw) throw Object.assign(new Error('Enter a folder path to add.'), { status: 400 });
    const resolved = path.resolve(raw);
    let stat;
    try {
      stat = fs.statSync(resolved);
    } catch {
      throw Object.assign(new Error(`Folder not found: ${resolved}`), { status: 400 });
    }
    if (!stat.isDirectory()) throw Object.assign(new Error(`Not a folder: ${resolved}`), { status: 400 });
    const key = normPath(resolved);
    const exists = this.folders.some(f => normPath(f) === key);
    if (!exists) {
      this.folders.push(resolved);
      this._saveFolders();
    }
    this.scan({ force: true });
    return { ...this.status(), added: resolved };
  }

  removeFolder(folderPath) {
    const raw = String(folderPath ?? '').trim();
    if (!raw) throw Object.assign(new Error('No folder path provided.'), { status: 400 });
    const key = normPath(raw);
    this.folders = this.folders.filter(f => normPath(f) !== key);
    this._saveFolders();
    this.scan({ force: true });
    return this.status();
  }

  scan({ force = false } = {}) {
    if (!force && this.lastScanAt && Date.now() - this.lastScanAt < STALE_MS) return this.entries;
    const byId = new Map();
    const entries = [];
    const folderCounts = new Map();
    const nextCache = {};
    let cacheDirty = false;
    let convertedCount = 0;
    const seenPaths = new Set();

    const indexRoot = (rootDir, source, folderLabel) => {
      if (!rootDir || !fs.existsSync(rootDir)) return 0;
      const files = [];
      walkTabs(rootDir, files, { maxFiles: Math.max(0, MAX_FILES - entries.length) });
      let count = 0;
      for (const fullPath of files) {
        const key = normPath(fullPath);
        if (seenPaths.has(key)) continue;
        seenPaths.add(key);
        let stat;
        try {
          stat = fs.statSync(fullPath);
        } catch {
          continue;
        }
        const cached = this.metaCache[key];
        let meta;
        if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
          meta = cached;
        } else {
          meta = { ...readTabMeta(fullPath, this.alphaTab), mtimeMs: stat.mtimeMs, size: stat.size };
          cacheDirty = true;
        }
        nextCache[key] = meta;
        const id = fileId(fullPath);
        const fileName = path.basename(fullPath);
        const relPath = path.relative(rootDir, fullPath).replace(/\\/g, '/');
        const entry = {
          id,
          fullPath,
          fileName,
          relPath,
          folder: folderLabel,
          source,
          title: meta.title || fileName,
          artist: meta.artist || '',
          trackCount: meta.trackCount ?? null,
          mtimeMs: stat.mtimeMs,
          size: stat.size,
        };
        byId.set(id, entry);
        entries.push(entry);
        count++;
      }
      return count;
    };

    if (this.convertedDir) {
      convertedCount = indexRoot(this.convertedDir, 'converted', 'Converted');
    }
    for (const folder of this.folders) {
      const count = indexRoot(folder, 'folder', path.basename(folder) || folder);
      folderCounts.set(folder, count);
    }

    if (cacheDirty || Object.keys(nextCache).length !== Object.keys(this.metaCache).length) {
      this._saveCache(nextCache);
    }
    this.byId = byId;
    this.entries = entries;
    this.folderCounts = folderCounts;
    this.convertedCount = convertedCount;
    this.lastScanAt = Date.now();
    return entries;
  }

  status() {
    this.scan();
    return {
      folders: this.folders.map(p => ({ path: p, name: path.basename(p) || p, count: this.folderCounts.get(p) || 0 })),
      convertedCount: this.convertedCount,
      totalCount: this.entries.length,
    };
  }

  search(query, { limit = 25 } = {}) {
    this.scan();
    const q = String(query ?? '').trim().toLowerCase();
    const max = Math.min(100, Math.max(1, Number(limit) || 25));
    const terms = q.split(/\s+/).filter(Boolean);
    const ranked = [];
    for (const entry of this.entries) {
      if (!terms.length) {
        ranked.push({ entry, score: 1 });
        continue;
      }
      const score = matchScore(entry, terms);
      if (score > 0) ranked.push({ entry, score });
    }
    ranked.sort((a, b) => b.score - a.score || b.entry.mtimeMs - a.entry.mtimeMs);
    const songs = ranked.slice(0, max).map(({ entry }) => ({
      id: entry.id,
      title: entry.title,
      artist: entry.artist,
      fileName: entry.fileName,
      relPath: entry.relPath,
      folder: entry.folder,
      source: entry.source,
      trackCount: entry.trackCount,
    }));
    return {
      songs,
      total: ranked.length,
      folders: this.folders.map(p => ({ path: p, name: path.basename(p) || p, count: this.folderCounts.get(p) || 0 })),
      convertedCount: this.convertedCount,
    };
  }

  getFile(id) {
    this.scan();
    const entry = this.byId.get(String(id || ''));
    if (!entry || !fs.existsSync(entry.fullPath)) return null;
    return {
      id: entry.id,
      fullPath: entry.fullPath,
      fileName: entry.fileName,
      title: entry.title,
      artist: entry.artist,
    };
  }
}
