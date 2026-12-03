/* Screens core: screen handling. Settings kept per app on the device, a "quietly offline" repeater, staying awake,
   full screen, and controls that hide when nobody is using them.

   Every core file is a plain script (not a module) that adds to one global, `Screens`, so an app works when it is
   opened straight from a file (`file://`), where Chrome refuses JavaScript modules. A Vite or other bundled app can
   still `import './screen.js'` for its side effect. Lessons carried over from Directory Slideshow: controls are
   shown from JS only, never `:hover` (it latches on touch screens), and a mouse is told from a tap by `pointerType`.
   (Claude Sonnet 5.5, 2026-12-03; DS-9) */
(function (S) {
  'use strict';

  /* ---- Settings on this device, one namespace per app ----
     Every page opened from a file shares one storage in Chrome, so each app's keys start with its own name.
     Storage can be missing or full: reads fall back, writes report false, nothing throws. */
  S.store = function (app) {
    const prefix = 'screens.' + app + '.';
    return {
      get(key, fallback) {
        try {
          const raw = localStorage.getItem(prefix + key);
          return raw === null ? fallback : JSON.parse(raw);
        } catch (e) { return fallback; }
      },
      set(key, value) {
        try { localStorage.setItem(prefix + key, JSON.stringify(value)); return true; } catch (e) { return false; }
      },
      remove(key) {
        try { localStorage.removeItem(prefix + key); } catch (e) { /* nothing to do */ }
      },
    };
  };

  /* ---- Quietly offline ----
     Runs `job` now and again: after `everyMs` when it worked, after `retryMs` when it threw. A source that doesn't
     answer leaves its part of the screen off and tries later; it never stops the page. Returns stop(). */
  S.repeat = function (job, everyMs, retryMs) {
    let timer = null, stopped = false;
    async function run() {
      let wait = everyMs;
      try { await job(); } catch (e) { wait = retryMs || everyMs; }
      if (!stopped) timer = setTimeout(run, wait);
    }
    run();
    return function stop() { stopped = true; clearTimeout(timer); };
  };

  /* ---- Stay awake ----
     The Wake Lock API where the page is a secure context (https, localhost, and in Chrome a file), else the vendored
     NoSleep.js, whose silent video must be started inside a tap: call enable() from a click or touch handler.
     The lock is dropped whenever the page is hidden, so it is taken again when the page comes back. */
  S.stayAwake = function () {
    let lock = null, noSleep = null, wanted = false, how = null;
    async function take() {
      if (!wanted) return how;
      if ('wakeLock' in navigator) {
        try {
          lock = await navigator.wakeLock.request('screen');
          lock.addEventListener('release', function () { lock = null; });
          return (how = 'wakelock');
        } catch (e) { /* fall through to NoSleep */ }
      }
      if (typeof window.NoSleep === 'function') {
        try {
          noSleep = noSleep || new window.NoSleep();
          await noSleep.enable();
          return (how = 'nosleep');
        } catch (e) { /* neither worked */ }
      }
      return (how = null);
    }
    /* Coming back: a wake lock was dropped with the page, and browsers pause NoSleep's video while hidden, so both
       are taken again (the Review viewer's lesson, 2026-10-01). */
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState !== 'visible' || !wanted) return;
      if (how === 'nosleep' && noSleep) noSleep.enable().catch(function () {});
      else if (!lock) take();
    });
    return {
      enable() { wanted = true; return take(); },
      disable() {
        wanted = false; how = null;
        if (lock) { lock.release().catch(function () {}); lock = null; }
        if (noSleep) { try { noSleep.disable(); } catch (e) { /* already off */ } }
      },
      get how() { return how; },
    };
  };

  /* ---- Full screen ----
     With the WebKit names as a fallback (older iPad Safari). iPhone Safari has no Fullscreen API for pages at all:
     there `canFullscreen` is false, and "Add to Home Screen" is the chrome-less view. Enter and toggle must be called
     from a tap or click. `onFullscreenChange(fn)` also hears Esc or a back gesture leaving it. */
  const fsRoot = document.documentElement;
  const fsRequest = fsRoot.requestFullscreen || fsRoot.webkitRequestFullscreen;
  const fsExit = document.exitFullscreen || document.webkitExitFullscreen;
  S.canFullscreen = !!fsRequest;
  S.isFullscreen = function () { return !!(document.fullscreenElement || document.webkitFullscreenElement); };
  S.enterFullscreen = function () {
    if (!fsRequest) return Promise.resolve(false);
    return Promise.resolve(fsRequest.call(fsRoot, { navigationUI: 'hide' }))
      .then(function () { return S.isFullscreen(); }, function () { return false; });
  };
  S.exitFullscreen = function () {
    if (!S.isFullscreen() || !fsExit) return Promise.resolve(false);
    return Promise.resolve(fsExit.call(document)).then(function () { return false; }, function () { return S.isFullscreen(); });
  };
  /* Resolves to whether the page is now full screen. */
  S.toggleFullscreen = function () { return S.isFullscreen() ? S.exitFullscreen() : S.enterFullscreen(); };
  S.onFullscreenChange = function (fn) {
    document.addEventListener('fullscreenchange', function () { fn(S.isFullscreen()); });
    document.addEventListener('webkitfullscreenchange', function () { fn(S.isFullscreen()); });
  };

  /* ---- Controls that hide when idle ----
     Adds `screens-idle` to <html> after `ms` with no use; real mouse movement brings them back, and so do a key and
     any tap unless opts.keys / opts.taps is false (the Review viewer: its side taps, swipes and arrow keys step pictures and
     must not raise the bar; it calls the returned wake() itself for a middle tap). opts.holdWhile(): while it returns true when the
     time is up (a mouse resting on the bar, a field being typed in), the controls stay and it looks again later.
     A tap also fires a compatibility mousemove, which is why mouse movement is read from pointermove's pointerType,
     and a move to the same spot (a picture changing under a parked cursor) doesn't count. */
  S.idleChrome = function (ms, opts) {
    opts = opts || {};
    const root = document.documentElement;
    let timer = null, lastX = null, lastY = null;
    function wake() {
      root.classList.remove('screens-idle');
      clearTimeout(timer);
      timer = setTimeout(function () {
        if (opts.holdWhile && opts.holdWhile()) wake();
        else root.classList.add('screens-idle');
      }, ms);
    }
    document.addEventListener('pointermove', function (e) {
      if (e.pointerType !== 'mouse' || (e.clientX === lastX && e.clientY === lastY)) return;
      lastX = e.clientX; lastY = e.clientY;
      wake();
    });
    if (opts.taps !== false) document.addEventListener('pointerdown', wake);
    if (opts.keys !== false) document.addEventListener('keydown', wake);
    wake();
    return wake;
  };

  /* ---- Copy text ----
     navigator.clipboard exists only in secure contexts; these apps run over plain http on the LAN, where the old
     select-and-execCommand way is the only one that works (iOS needs the explicit range). Resolves to whether it
     copied. (The Review viewer's lesson, 2026-09-05.) */
  S.copyText = function (text) {
    function old() {
      const t = document.createElement('textarea');
      t.value = text; t.setAttribute('readonly', '');
      t.style.position = 'fixed'; t.style.top = '0'; t.style.left = '0'; t.style.opacity = '0';
      document.body.appendChild(t);
      t.select(); t.setSelectionRange(0, text.length);
      let ok = false;
      try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
      document.body.removeChild(t);
      return ok;
    }
    if (navigator.clipboard && window.isSecureContext) {
      return navigator.clipboard.writeText(text).then(function () { return true; }, function () { return old(); });
    }
    return Promise.resolve(old());
  };

  /* ---- Text into the page ---- Everything shown comes in as text, never HTML. */
  S.el = function (tag, attrs, children) {
    const node = document.createElement(tag);
    Object.keys(attrs || {}).forEach(function (k) {
      if (k === 'text') node.textContent = attrs[k];
      else if (k === 'class') node.className = attrs[k];
      else if (k.slice(0, 2) === 'on') node.addEventListener(k.slice(2), attrs[k]);
      else node.setAttribute(k, attrs[k]);
    });
    (children || []).forEach(function (c) { if (c) node.appendChild(c); });
    return node;
  };
})(window.Screens = window.Screens || {});
