/* Screens core: pictures. Every source turns its pictures into the one picture record (the same shape
   backend/piwigo.py makes), and a playlist hands them to an engine in order, skipping any that won't load.

       {id, url, full, width, height, title, date, albums, caption: {who, where, when, words}}

   Sources here need no server of ours:
     bundled(paths)    files in the app's own folder (a page opened from a file can't list a folder, so the build
                       writes the list into pictures/list.js as Screens.bundled)
     uploads(app)      pictures added on this device, kept in the browser (IndexedDB), with a small thumbnail each
     piwigo(base, id)  a Piwigo gallery read as a guest straight from its ws.php (Piwigo must send a CORS header
                       for a page from elsewhere to read it; images themselves need none)
   No source ever puts a caption on a wall: the record carries it, an app decides. (Claude Sonnet 5.5, 2026-12-03; DS-9) */
(function (S) {
  'use strict';
  const P = S.pictures = {};

  P.record = function (r) {
    return {
      id: r.id, url: r.url, full: r.full || r.url, width: r.width || 0, height: r.height || 0,
      title: r.title || '', date: r.date || '', albums: r.albums || [],
      caption: Object.assign({ who: '', where: '', when: '', words: '' }, r.caption || {}),
    };
  };

  /* ---- Bundled with the app ---- */
  P.bundled = function (paths) {
    return (paths || []).map(function (p) {
      return P.record({ id: 'file:' + p, url: p, title: p.split('/').pop() });
    });
  };

  /* ---- Uploads kept on this device ----
     One IndexedDB database per app (`screens.<app>`), store `pictures`: {id, name, blob, thumb, createdAt}. */
  P.uploads = function (app) {
    const DB = 'screens.' + app;
    const urls = new Map();  // id -> blob: URL, made once per picture
    function open() {
      return new Promise(function (resolve, reject) {
        const req = indexedDB.open(DB, 1);
        req.onupgradeneeded = function () { req.result.createObjectStore('pictures', { keyPath: 'id' }); };
        req.onsuccess = function () { resolve(req.result); };
        req.onerror = function () { reject(req.error); };
      });
    }
    function run(mode, fn) {
      return open().then(function (db) {
        return new Promise(function (resolve, reject) {
          const tx = db.transaction('pictures', mode);
          const out = fn(tx.objectStore('pictures'));
          tx.oncomplete = function () { db.close(); resolve(out && 'result' in out ? out.result : out); };
          tx.onerror = function () { db.close(); reject(tx.error); };
        });
      });
    }
    function thumb(blob, size) {
      return new Promise(function (resolve) {
        const img = new Image(), url = URL.createObjectURL(blob);
        img.onload = function () {
          const r = img.width / img.height, c = document.createElement('canvas');
          c.width = r >= 1 ? size : Math.round(size * r);
          c.height = r >= 1 ? Math.round(size / r) : size;
          c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
          URL.revokeObjectURL(url);
          resolve({ thumb: c.toDataURL('image/jpeg', 0.8), width: img.width, height: img.height });
        };
        img.onerror = function () { URL.revokeObjectURL(url); resolve(null); };
        img.src = url;
      });
    }
    return {
      /* Records for every upload, oldest first. */
      list() {
        return run('readonly', function (s) { return s.getAll(); }).then(function (rows) {
          return (rows || []).sort(function (a, b) { return a.createdAt - b.createdAt; }).map(function (r) {
            if (!urls.has(r.id)) urls.set(r.id, URL.createObjectURL(r.blob));
            return Object.assign(P.record({
              id: 'upload:' + r.id, url: urls.get(r.id), width: r.width, height: r.height, title: r.name,
              date: new Date(r.createdAt).toISOString(),
            }), { thumb: r.thumb, uploadId: r.id });
          });
        });
      },
      /* Add files from an <input type=file>; files that aren't pictures are left out. Resolves to the new ids. */
      add(files) {
        const list = Array.prototype.slice.call(files || []);
        return list.reduce(function (chain, f) {
          return chain.then(function (ids) {
            if (!/^image\//.test(f.type)) return ids;
            return thumb(f, 240).then(function (t) {
              if (!t) return ids;
              const row = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 7), name: f.name,
                blob: f, thumb: t.thumb, width: t.width, height: t.height, createdAt: Date.now() };
              return run('readwrite', function (s) { s.put(row); }).then(function () { return ids.concat(row.id); });
            });
          });
        }, Promise.resolve([]));
      },
      /* Keep a row as it is, id included: for bringing over pictures an older app kept (see the Timer App). */
      put(row) {
        return run('readwrite', function (s) {
          s.put(Object.assign({ width: 0, height: 0, createdAt: Date.now() }, row));
        });
      },
      remove(uploadId) {
        if (urls.has(uploadId)) { URL.revokeObjectURL(urls.get(uploadId)); urls.delete(uploadId); }
        return run('readwrite', function (s) { s.delete(uploadId); });
      },
    };
  };

  /* ---- Piwigo, as a guest ----
     Piwigo answers JSON as text/plain, reports errors as HTTP 200 with "stat": "fail", and sends some numbers as
     strings (WallFrames' and the Roku's lessons). Album 0 means every picture guests can see. */
  P.piwigo = function (base) {
    base = String(base || '').replace(/\/+$/, '');
    function ws(method, params) {
      const q = new URLSearchParams(Object.assign({ format: 'json', method: method }, params || {}));
      return fetch(base + '/ws.php?' + q.toString(), { cache: 'no-cache' })
        .then(function (r) { if (!r.ok) throw new Error('Piwigo answered ' + r.status); return r.text(); })
        .then(function (t) {
          const j = JSON.parse(t);
          if (j.stat !== 'ok') throw new Error(j.message || 'Piwigo refused');
          return j.result;
        });
    }
    function size(d) { return d ? { url: d.url, width: +d.width || 0, height: +d.height || 0 } : null; }
    return {
      /* Albums with pictures, each with its path as a label ("School photos / School · ClassDojo"), by label.
         A parent counts its sub-albums' pictures (total_nb_images), as WallFrames' list does. */
      albums() {
        return ws('pwg.categories.getList', { recursive: 'true' }).then(function (res) {
          const all = res.categories || [];
          const names = new Map(all.map(function (c) { return [String(c.id), c.name]; }));
          return all.filter(function (c) { return +c.total_nb_images > 0; }).map(function (c) {
            const path = String(c.uppercats || c.id).split(',').map(function (id) { return names.get(id) || id; });
            return { id: +c.id, name: c.name, label: path.join(' / '), count: +c.total_nb_images };
          }).sort(function (a, b) { return a.label.localeCompare(b.label); });
        });
      },
      /* Up to `most` pictures (500 a page), in Piwigo's own order. */
      pictures(albumId, most) {
        most = most || 5000;
        const out = [];
        function page(n) {
          /* Without cat_id, recursive getImages is every picture guests can see (the Roku's request). */
          const params = { recursive: 'true', per_page: 500, page: n };
          if (+albumId) params.cat_id = +albumId;
          return ws('pwg.categories.getImages', params).then(function (res) {
            const imgs = res.images || [];
            imgs.forEach(function (im) {
              const d = im.derivatives || {};
              const best = size(d.xlarge) || size(d.large) || size(d.medium) || { url: im.element_url };
              out.push(P.record({
                id: 'piwigo:' + im.id, url: best.url, full: im.element_url,
                width: best.width || +im.width, height: best.height || +im.height,
                title: im.name || '', date: im.date_creation || '',
              }));
            });
            const total = +((res.paging || {}).total_count) || 0;
            if (imgs.length === 500 && out.length < Math.min(total || most, most)) return page(n + 1);
            return out.slice(0, most);
          });
        }
        return page(0);
      },
    };
  };

  /* ---- Playlist ----
     Holds the records an engine shows: in order or shuffled, a picture that wouldn't load is skipped until the list
     is set again, and setting a new list keeps going from the picture on screen when it is still in it. */
  P.Playlist = function (order) {
    let source = [], items = [], at = -1, bad = new Set();
    function shuffle(a) {
      for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); const t = a[i]; a[i] = a[j]; a[j] = t; }
      return a;
    }
    return {
      set(records) {
        const current = items[at] && items[at].id;
        source = records.slice();
        items = order === 'random' ? shuffle(records.slice()) : records.slice();
        bad = new Set();
        at = Math.max(-1, items.findIndex(function (r) { return r.id === current; }));
      },
      next() {
        for (let n = 0; n < items.length; n++) {
          at = (at + 1) % items.length;
          if (!bad.has(items[at].id)) return items[at];
        }
        return null;  // nothing left that loads
      },
      /* In order or shuffled from now on; pictures that wouldn't load stay skipped. */
      setOrder(next) {
        order = next;
        items = order === 'random' ? shuffle(source.slice()) : source.slice();
        at = -1;
      },
      markBad(record) { if (record) bad.add(record.id); },
      /* True when every picture has failed to load. */
      get allBad() { return items.length > 0 && items.every(function (r) { return bad.has(r.id); }); },
      get size() { return items.length; },
    };
  };
})(window.Screens = window.Screens || {});
