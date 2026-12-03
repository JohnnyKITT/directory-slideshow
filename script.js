// The viewer's page: one image at a time from a folder (or a Piwigo album), with the slideshow timer, triage keys
// (k/e/d), the caption editor (c), the generation-settings strip and popup (i, p), tap zones and swipes, and full
// screen with stay-awake. It reads everything from backend/main.py's /api/... routes. Sections below:
//   state and helpers · the top bar · active folder and folder picker · loading the list · showing an image ·
//   caption editor · slideshow and navigation · triage · tap zones and swipe · full screen · keys ·
//   generation settings (strip, then popup)
// What each part is for, and the rules it keeps, are in CLAUDE.md. (Header: Claude Sonnet 5.5, 2026-12-03)
// On the Screens core since 2026-12-03 (merge step 4): core/screen.js gives the hiding top bar, full screen,
// staying awake and copying; core/pictures.js the picture record, which folder pictures now are too. Everything
// else (captions, triage, metadata, tap zones) is this viewer's own. (Claude Sonnet 5.5, 2026-12-03)
const S = window.Screens;
let images = [];        // active list (sorted or shuffled)
let imagesSorted = [];  // always the original sorted order
let isRandom = false;
let currentIndex = 0;
let isPlaying = false;
let timerId = null;
let currentFolder = '';  // active subfolder ("" = root)
// Where the pictures come from (DS-4, Claude Sonnet 5.5, 2026-12-02). Either way `images` holds picture records
// (core/pictures.js). 'folder': records made here from /api/images' file names, each with `rel`, its path under the
// active dir. 'piwigo': records from /api/piwigo/pictures (backend/piwigo.py), shown read-only: the caption panel
// shows the record's caption, and keep/edit/delete refuse.
let source = 'folder';
let piwigoAlbum = null;    // album id while source is 'piwigo'
let piwigoAlbums = [];     // [{id, label, count}] from /api/piwigo/albums
const PIWIGO_VALUE = 'piwigo:';   // folder-select values for albums: "piwigo:<id>"
const isPiwigo = () => source === 'piwigo';
const DISPLAY_DURATION = 5000;

// Caption editor state (Claude Opus 4.8, 2026-07-27)
let captionMode = false;
let captionDirty = false;
let captionLoadedFor = null;  // base-relative filename currently shown in the textarea
let captionLoadToken = 0;     // guards against out-of-order fetch responses

const imgElement = document.getElementById('current-image');
const infoElement = document.getElementById('image-info');
const playPauseBtn = document.getElementById('play-pause-btn');
const jumpInput = document.getElementById('jump-input');
const jumpTotal = document.getElementById('jump-total');
const tagFlash = document.getElementById('tag-flash');
const folderSelect = document.getElementById('folder-select');
const uiOverlay = document.getElementById('ui-overlay');
const imageWrapper = document.getElementById('image-wrapper');
const randomBtn = document.getElementById('btn-random');
const fullscreenBtn = document.getElementById('btn-fullscreen');
const dirForm = document.getElementById('dir-form');
const dirInput = document.getElementById('dir-input');
const captionBtn = document.getElementById('btn-caption');
const captionPanel = document.getElementById('caption-panel');
const captionText = document.getElementById('caption-text');
const captionStatus = document.getElementById('caption-status');
const captionSaveBtn = document.getElementById('caption-save-btn');

// iOS keyboard handling: mirror the visual viewport into CSS vars so the caption
// panel's save bar stays above the on-screen keyboard. --kb-inset = how far the
// keyboard intrudes from the bottom; --vvh = current visible height. Without this,
// body{overflow:hidden} leaves the save button stranded off-screen on iPad.
// (Claude Opus 4.8, 2026-07-27)
function updateViewportInsets() {
    const vv = window.visualViewport;
    if (!vv) return;
    const kbInset = Math.max(0, window.innerHeight - vv.height - vv.offsetTop);
    const root = document.documentElement.style;
    root.setProperty('--kb-inset', kbInset + 'px');
    root.setProperty('--vvh', vv.height + 'px');
}
if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', updateViewportInsets);
    window.visualViewport.addEventListener('scroll', updateViewportInsets);
    updateViewportInsets();
}

function shuffle(arr) {
    for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [arr[i], arr[j]] = [arr[j], arr[i]];
    }
}

// Top bar visibility (Claude Fable 5.1, 2026-10-01; on the core since 2026-12-03). The core's idleChrome sets
// html.screens-idle after 3 s with nothing touching the bar; style.css hides the bar on it. Never a :hover rule: on
// a touch screen :hover latches on the first tap. What shows it: real mouse movement (not a tap's compatibility
// mousemove, not a picture changing under a parked cursor), a tap in the middle of the image, and pressing the bar
// itself. Side taps, swipes and keys deliberately do not (taps: false, keys: false), as before the core. A mouse resting on the bar or a field
// being typed in holds it up.
const OVERLAY_HIDE_MS = 3000;
let mouseOnOverlay = false;

function overlayInUse() {
    const active = document.activeElement;
    return mouseOnOverlay || (uiOverlay.contains(active) && active.matches('input, select'));
}

const showOverlay = S.idleChrome(OVERLAY_HIDE_MS, { taps: false, keys: false, holdWhile: overlayInUse });
uiOverlay.addEventListener('pointerenter', (e) => { if (e.pointerType === 'mouse') mouseOnOverlay = true; });
uiOverlay.addEventListener('pointerleave', () => { mouseOnOverlay = false; });
uiOverlay.addEventListener('pointerdown', showOverlay);   // pressing its buttons restarts the countdown

// --- Active directory switching (Claude Opus 4.8, 2026-07-27) ---
async function loadConfig() {
    try {
        const res = await fetch('/api/config');
        if (res.ok) {
            const cfg = await res.json();
            const saved = localStorage.getItem('slideshowDir');
            if (saved && saved !== cfg.dir) {
                // Restore the last directory the user pointed at (survives service restarts)
                const ok = await setDir(saved, /*silent=*/true);
                if (ok) return;
            }
            dirInput.value = cfg.dir;
        }
    } catch (err) { console.error('config load failed', err); }
}

async function setDir(path, silent = false) {
    try {
        const res = await fetch('/api/set-dir', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ path }),
        });
        if (!res.ok) {
            const msg = (await res.json().catch(() => ({}))).detail || res.statusText;
            infoElement.textContent = `Cannot open directory: ${msg}`;
            return false;
        }
        const data = await res.json();
        dirInput.value = data.dir;
        localStorage.setItem('slideshowDir', data.dir);
        currentFolder = '';
        setSource('folder');
        stopTimer(); isPlaying = false; playPauseBtn.textContent = '⏵';
        await fetchFolders();
        await fetchImages();
        return true;
    } catch (err) {
        console.error('set-dir failed', err);
        if (!silent) infoElement.textContent = 'Error switching directory.';
        return false;
    }
}

// --- Folder picker: drives, then subfolders (Claude Sonnet 5.5, 2026-10-07) ---
let browseOpen = false, browsePath = '', browseParent = null;
const browseModal = document.getElementById('browse-modal');
const browseList = document.getElementById('browse-list');
const browsePathEl = document.getElementById('browse-path');
const browseUseBtn = document.getElementById('browse-use');

async function browseTo(path) {
    try {
        const res = await fetch('/api/browse?path=' + encodeURIComponent(path));
        if (!res.ok) return;
        const d = await res.json();
        browsePath = d.path; browseParent = d.parent;
        browsePathEl.textContent = d.path || 'This computer';
        browseUseBtn.disabled = !d.path;
        document.getElementById('browse-up').disabled = d.parent === null;
        browseList.textContent = '';
        const sep = d.path.includes('\\') ? '\\' : '/';
        for (const name of d.dirs) {
            const b = document.createElement('button');
            b.type = 'button'; b.className = 'browse-item';
            b.textContent = '\u{1F4C1} ' + name;
            // a drive entry ("D:\\") is already a full path; a folder is joined onto the current one
            const full = d.path ? (d.path.endsWith(sep) ? d.path : d.path + sep) + name : name;
            b.addEventListener('click', () => browseTo(full));
            browseList.appendChild(b);
        }
        if (!d.dirs.length) browseList.textContent = 'No subfolders.';
    } catch (err) { console.error('browse failed', err); }
}
function openBrowse() {
    browseOpen = true;
    browseModal.classList.remove('hidden');
    browseTo(dirInput.value);
}
function closeBrowse() { browseOpen = false; browseModal.classList.add('hidden'); }
document.getElementById('browse-btn').addEventListener('click', openBrowse);
document.getElementById('browse-close').addEventListener('click', closeBrowse);
document.getElementById('browse-up').addEventListener('click', () => browseTo(browseParent ?? ''));
browseModal.addEventListener('click', (e) => { if (e.target === browseModal) closeBrowse(); });
browseUseBtn.addEventListener('click', async () => { if (browsePath && await setDir(browsePath)) closeBrowse(); });

// Fetch and populate folder dropdown (Claude Sonnet 4.6, 2026-06-29)
// Piwigo's albums follow the folders, under their own heading (DS-4, Claude Sonnet 5.5, 2026-12-02). Built with
// DOM calls, not innerHTML: album and folder names are text from elsewhere.
async function fetchFolders() {
    let folders = [];
    try {
        const res = await fetch('/api/folders');
        if (res.ok) folders = await res.json();
    } catch (err) {
        console.error('Failed to fetch folders', err);
    }
    try {
        const res = await fetch('/api/piwigo/albums');
        const data = res.ok ? await res.json() : {};
        piwigoAlbums = data.albums || [];
        if (data.error) console.warn('Piwigo:', data.error);
    } catch (err) {
        piwigoAlbums = [];
    }
    folderSelect.textContent = '';
    if (folders.length) {
        const group = piwigoAlbums.length ? document.createElement('optgroup') : folderSelect;
        if (group !== folderSelect) { group.label = 'Folders'; folderSelect.appendChild(group); }
        for (const f of folders) group.appendChild(new Option(f === '' ? '/ (root)' : f, f));
    }
    if (piwigoAlbums.length) {
        const group = document.createElement('optgroup');
        group.label = 'Piwigo (read-only)';
        for (const a of piwigoAlbums) group.appendChild(new Option(`${a.label} (${a.count})`, PIWIGO_VALUE + a.id));
        folderSelect.appendChild(group);
    }
    folderSelect.value = isPiwigo() ? PIWIGO_VALUE + piwigoAlbum : currentFolder;
}

function setSource(kind, albumId = null) {
    source = kind;
    piwigoAlbum = kind === 'piwigo' ? albumId : null;
    document.body.classList.toggle('src-piwigo', kind === 'piwigo');
}

async function fetchImages() {
    try {
        if (isPiwigo()) {
            const response = await fetch(`/api/piwigo/pictures?album=${encodeURIComponent(piwigoAlbum)}`);
            if (!response.ok) throw new Error('Failed to fetch Piwigo pictures');
            const data = await response.json();
            if (data.error) { infoElement.textContent = `Piwigo: ${data.error}`; }
            imagesSorted = data.pictures || [];
            failedInARow = 0;
        } else {
            const url = currentFolder ? `/api/images?folder=${encodeURIComponent(currentFolder)}` : '/api/images';
            const response = await fetch(url);
            if (!response.ok) throw new Error('Failed to fetch images');
            imagesSorted = (await response.json()).map(folderRecord);
            failedInARow = 0;
        }
        images = [...imagesSorted];
        if (isRandom) shuffle(images);
        if (images.length > 0) {
            const urlN = parseInt(new URLSearchParams(window.location.search).get('n'), 10);
            showImage((urlN >= 1 && urlN <= images.length) ? urlN - 1 : 0);
        } else {
            infoElement.textContent = 'No images found here.';
            imgElement.src = '';
            if (captionMode) { captionText.value = ''; captionLoadedFor = null; setCaptionStatus('', ''); }
            refreshMetadata();
        }
    } catch (err) {
        console.error(err);
        infoElement.textContent = 'Error loading images.';
    }
}

// A file in the active folder as a picture record; `rel` is what the caption, metadata and triage routes take.
function folderRecord(name) {
    const rel = currentFolder ? `${currentFolder}/${name}` : name;
    return Object.assign(S.pictures.record({ id: 'file:' + rel, url: `/api/image?rel=${encodeURIComponent(rel)}`, title: name }), { rel });
}

// Decided by what the item is, not by `source`: while a new list loads, the old one is still on screen.
const isPiwigoItem = (item) => !!item && String(item.id).startsWith('piwigo:');

function currentRel() {
    const item = images[currentIndex];
    return item.rel || item.id;
}

const imageUrl = (item) => item.url;   // a Piwigo picture loads from Piwigo directly

function imageLabel(item) {
    if (isPiwigoItem(item)) {
        const album = (piwigoAlbums.find(a => a.id === piwigoAlbum) || {}).label || 'Piwigo';
        return `${album} · ${(item.albums || []).join(', ') || item.title} · ${(item.date || '').slice(0, 10)}`;
    }
    return item.rel;
}

function showImage(index) {
    if (images.length === 0) { infoElement.textContent = 'No images remaining.'; imgElement.src = ''; return; }
    if (index < 0) index = images.length - 1;
    if (index >= images.length) index = 0;
    currentIndex = index;
    imgElement.src = imageUrl(images[currentIndex]);
    const label = imageLabel(images[currentIndex]);
    infoElement.textContent = `Image ${currentIndex + 1} of ${images.length}: ${label}`;
    jumpTotal.textContent = `of ${images.length}`;
    jumpInput.max = images.length;
    if (captionMode) loadCaption(currentRel());
    refreshMetadata();
}

// A picture that won't load is skipped, but only until every picture in the list has failed in a row: a folder of
// broken files used to skip forever. Any picture that loads resets the count, as does a new list. A cleared src
// (empty list) is not a failure. (Claude Sonnet 5.5, 2026-12-02)
let failedInARow = 0;
imgElement.onload = () => { failedInARow = 0; };
imgElement.onerror = () => {
    if (!imgElement.getAttribute('src') || images.length === 0) return;
    console.warn('Failed to load:', images[currentIndex]);
    failedInARow++;
    if (failedInARow >= images.length) {
        stopTimer(); isPlaying = false; playPauseBtn.textContent = '⏵';
        infoElement.textContent = images.length === 1
            ? 'The one image here could not be loaded.'
            : `None of the ${images.length} images here could be loaded.`;
        return;
    }
    nextImage();
};

// --- Caption editor (Claude Opus 4.8, 2026-07-27) ---
function setCaptionStatus(text, cls) {
    captionStatus.textContent = text;
    captionStatus.className = cls || '';
}

// A Piwigo picture's caption is its record's, shown read-only: Piwigo is never written from here.
function showRecordCaption(item) {
    const c = item.caption || {};
    const head = [c.who, c.where, c.when].filter(Boolean).join(' · ');
    captionText.value = [head, c.words].filter(Boolean).join('\n\n');
    setCaptionStatus(head || c.words ? 'From Piwigo · read-only' : 'No caption in Piwigo', '');
}

async function loadCaption(rel) {
    const token = ++captionLoadToken;
    captionLoadedFor = rel;
    captionDirty = false;
    captionText.readOnly = isPiwigo();
    captionSaveBtn.disabled = isPiwigo();
    if (isPiwigo()) { if (isPiwigoItem(images[currentIndex])) showRecordCaption(images[currentIndex]); return; }
    try {
        const res = await fetch(`/api/caption?filename=${encodeURIComponent(rel)}`);
        if (token !== captionLoadToken) return;  // a newer image was selected; drop this response
        if (!res.ok) { setCaptionStatus('Error reading caption', 'error'); return; }
        const data = await res.json();
        captionText.value = data.caption || '';
        setCaptionStatus(data.exists ? 'Saved' : 'No caption file yet', data.exists ? 'saved' : '');
    } catch (err) {
        if (token === captionLoadToken) setCaptionStatus('Error reading caption', 'error');
    }
}

// Synchronously capture the current edit and POST it (fire-and-forget) BEFORE the
// textarea gets overwritten by the next image. Used on every "leave image" path.
function flushCaption() {
    if (!captionMode || !captionDirty || !captionLoadedFor) return;
    const rel = captionLoadedFor;
    const caption = captionText.value;
    captionDirty = false;
    postCaption(rel, caption);
}

async function postCaption(rel, caption) {
    try {
        const res = await fetch('/api/caption', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ filename: rel, caption }),
        });
        if (!res.ok) throw new Error(await res.text());
        if (captionLoadedFor === rel && !captionDirty) setCaptionStatus('Saved', 'saved');
        return true;
    } catch (err) {
        console.error('caption save failed', err);
        setCaptionStatus('Save failed — check server', 'error');
        return false;
    }
}

function saveCaptionNow() {
    if (!captionMode || !captionLoadedFor) return;
    captionDirty = false;
    setCaptionStatus('Saving…', '');
    postCaption(captionLoadedFor, captionText.value);
}

function toggleCaptionMode() {
    captionMode = !captionMode;
    captionBtn.classList.toggle('active', captionMode);
    if (captionMode) {
        captionPanel.classList.remove('hidden');
        stopTimer(); isPlaying = false; playPauseBtn.textContent = '⏵';  // pause while editing
        if (images.length > 0) loadCaption(currentRel());
    } else {
        flushCaption();
        captionPanel.classList.add('hidden');
    }
}

function startSlideshow() {
    stopTimer();
    if (isPlaying) timerId = setInterval(nextImage, DISPLAY_DURATION);
}

function stopTimer() {
    if (timerId) { clearInterval(timerId); timerId = null; }
}

function nextImage() { flushCaption(); showImage(currentIndex + 1); }
function prevImage() { flushCaption(); showImage(currentIndex - 1); }

// A manual step: move one image and restart the slide timer so the new image gets its full time.
function stepImage(delta) {
    delta > 0 ? nextImage() : prevImage();
    if (isPlaying) startSlideshow();
}

function togglePlayPause() {
    isPlaying = !isPlaying;
    playPauseBtn.textContent = isPlaying ? '⏸' : '⏵';
    isPlaying ? startSlideshow() : stopTimer();
}

function doJump() {
    const n = parseInt(jumpInput.value, 10);
    if (!isNaN(n) && n >= 1 && n <= images.length) {
        flushCaption();
        showImage(n - 1);
        if (isPlaying) startSlideshow();
    }
    jumpInput.value = '';
    jumpInput.blur();
}

// Toggle random/sequential order (Claude Sonnet 4.6, 2026-06-15). On the 🔀 button and
// `r` since 2026-10-01 — tapping the image now navigates instead.
function toggleRandom() {
    const current = images[currentIndex];
    isRandom = !isRandom;
    randomBtn.classList.toggle('active', isRandom);
    if (isRandom) {
        images = [...imagesSorted];
        shuffle(images);
        flash('RANDOM', '#ffd700');
    } else {
        images = [...imagesSorted];
        flash('ORDER', '#94a3b8');
    }
    currentIndex = images.indexOf(current);
    if (currentIndex === -1) currentIndex = 0;
    showImage(currentIndex);
}

// Tag current image: call server, remove from both lists, advance (Claude Sonnet 4.6, 2026-06-15)
async function tagCurrent(tag) {
    if (images.length === 0) return;
    if (isPiwigo() && tag !== 'skip') { flash('READ-ONLY', '#f97316'); return; }   // Piwigo is never changed from here
    if (isPiwigo()) { showImage(currentIndex + 1); if (isPlaying) startSlideshow(); return; }
    flushCaption();
    const item = images[currentIndex];

    const colors = { keep: '#22c55e', edit: '#3b82f6', delete: '#ef4444', skip: '#94a3b8' };
    flash(tag.toUpperCase(), colors[tag]);

    const body = { tag };
    // The folder-relative path, so the server finds the right file (Claude Sonnet 4.6, 2026-06-29)
    body.filename = item.rel;

    try {
        const res = await fetch('/api/tag', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        });
        // The label above flashes before the server answers; overwrite it on failure so a
        // refused move (e.g. root-owned files) doesn't read as done (Claude Opus 5.5, 2026-10-26)
        if (!res.ok) {
            console.error('Tag failed', await res.text());
            flash(res.status === 403 ? 'NO PERMISSION' : 'FAILED', '#f97316');
            return;
        }
    } catch (err) {
        console.error('Tag request error', err);
        flash('FAILED', '#f97316');
        return;
    }

    if (tag !== 'skip') {
        images.splice(currentIndex, 1);
        const si = imagesSorted.indexOf(item);
        if (si !== -1) imagesSorted.splice(si, 1);
        showImage(currentIndex < images.length ? currentIndex : images.length - 1);
    } else {
        showImage(currentIndex + 1);
    }
    if (isPlaying) startSlideshow();
}

function flash(label, color) {
    tagFlash.textContent = label;
    tagFlash.style.color = color;
    tagFlash.classList.add('visible');
    setTimeout(() => tagFlash.classList.remove('visible'), 700);
}

// Event listeners
document.getElementById('next-btn').addEventListener('click', () => stepImage(1));
document.getElementById('prev-btn').addEventListener('click', () => stepImage(-1));
randomBtn.addEventListener('click', toggleRandom);
playPauseBtn.addEventListener('click', togglePlayPause);
document.getElementById('jump-form').addEventListener('submit', (e) => { e.preventDefault(); doJump(); });
jumpInput.addEventListener('keydown', (e) => e.stopPropagation());

document.getElementById('btn-caption').addEventListener('click', toggleCaptionMode);
document.getElementById('btn-keep').addEventListener('click', () => tagCurrent('keep'));
document.getElementById('btn-edit').addEventListener('click', () => tagCurrent('edit'));
document.getElementById('btn-delete').addEventListener('click', () => tagCurrent('delete'));
document.getElementById('btn-skip').addEventListener('click', () => tagCurrent('skip'));

captionSaveBtn.addEventListener('click', saveCaptionNow);
captionText.addEventListener('input', () => { captionDirty = true; setCaptionStatus('Unsaved changes', 'dirty'); });
captionText.addEventListener('keydown', (e) => {
    e.stopPropagation();  // don't trigger slideshow shortcuts while typing
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); saveCaptionNow(); }
    if (e.key === 'Escape') captionText.blur();
});

dirForm.addEventListener('submit', (e) => {
    e.preventDefault();
    if (dirInput.value.trim()) setDir(dirInput.value.trim());
    dirInput.blur();   // a focused field holds the top bar open
});
dirInput.addEventListener('keydown', (e) => e.stopPropagation());

// --- Tap zones + swipe on the image area (Claude Fable 5.1, 2026-10-01) ---
// Left third = previous, right third = next, middle = bring up the top bar. Thirds of
// the screen, not of the picture, so a narrow portrait image still has usable sides.
// A horizontal swipe also steps (finger moves left = next) and never shows the bar.
const SWIPE_MIN_PX = 50;
let swipeStart = null;   // {x, y} of a one-finger touch that could become a swipe
let lastSwipeAt = 0;

// While pinch-zoomed, one finger pans the zoomed picture — neither a swipe nor a tap.
function isPinchZoomed() {
    return !!window.visualViewport && window.visualViewport.scale > 1.05;
}

imageWrapper.addEventListener('touchstart', (e) => {
    swipeStart = (e.touches.length === 1 && !isPinchZoomed())
        ? { x: e.touches[0].clientX, y: e.touches[0].clientY }
        : null;
}, { passive: true });

imageWrapper.addEventListener('touchmove', (e) => {
    if (e.touches.length > 1) swipeStart = null;   // second finger down: it's a pinch
}, { passive: true });

imageWrapper.addEventListener('touchcancel', () => { swipeStart = null; }, { passive: true });

imageWrapper.addEventListener('touchend', (e) => {
    const start = swipeStart;
    swipeStart = null;
    if (!start || e.touches.length > 0) return;
    const dx = e.changedTouches[0].clientX - start.x;
    const dy = e.changedTouches[0].clientY - start.y;
    if (Math.abs(dx) < SWIPE_MIN_PX || Math.abs(dx) < Math.abs(dy) * 1.5) return;   // too short, or mostly vertical
    lastSwipeAt = Date.now();
    stepImage(dx < 0 ? 1 : -1);
}, { passive: true });

imageWrapper.addEventListener('click', (e) => {
    if (Date.now() - lastSwipeAt < 500) return;   // the click some browsers send after a swipe
    if (isPinchZoomed()) return;
    // Tapping the picture is also the way out of a top-bar field left focused.
    if (uiOverlay.contains(document.activeElement)) document.activeElement.blur();
    const third = window.innerWidth / 3;
    if (e.clientX < third) stepImage(-1);
    else if (e.clientX > 2 * third) stepImage(1);
    else showOverlay();
});

// --- Full screen + keep the screen awake (Claude Fable 5.1, 2026-10-01; on the core since 2026-12-03) ---
// One button for both, since a slideshow left running wants both. The two halves are independent on purpose:
// iPhone Safari has no Fullscreen API for pages (there the button only holds the screen awake; "Add to Home Screen"
// gives the chrome-less view). Staying awake is the core's: the Wake Lock API where the page is secure, else the
// vendored NoSleep.js's silent video, which is what works on the LAN's plain http and must start inside the tap.
const awake = S.stayAwake();
let immersive = false;   // what the user asked for; the browser can drop fullscreen on its own

function setImmersive(on) {
    immersive = on;
    fullscreenBtn.classList.toggle('active', on);
    if (on) awake.enable();
    else awake.disable();
}

function toggleFullscreen() {
    if (!immersive) {
        setImmersive(true);   // first, synchronously: the video fallback must start inside the tap
        if (S.canFullscreen) S.enterFullscreen();
        else flash('AWAKE', '#38bdf8');   // no fullscreen here; say what the button did do
    } else {
        setImmersive(false);
        S.exitFullscreen();
    }
}

// Esc / the Android back gesture leave fullscreen without going through the button.
S.onFullscreenChange((full) => { if (!full && immersive) setImmersive(false); });

fullscreenBtn.addEventListener('click', toggleFullscreen);

// Folder change: reload images in selected folder (Claude Sonnet 4.6, 2026-06-29)
folderSelect.addEventListener('change', () => {
    folderSelect.blur();   // a focused field holds the top bar open
    flushCaption();
    const v = folderSelect.value;
    if (v.startsWith(PIWIGO_VALUE)) setSource('piwigo', parseInt(v.slice(PIWIGO_VALUE.length), 10));
    else { setSource('folder'); currentFolder = v; }
    stopTimer();
    isPlaying = false;
    playPauseBtn.textContent = '⏵';
    fetchImages();
});

document.addEventListener('keydown', (e) => {
    if (document.activeElement === jumpInput || document.activeElement === captionText || document.activeElement === dirInput) return;
    if (browseOpen) {
        if (e.key === 'Escape') { e.preventDefault(); closeBrowse(); }
        return;
    }
    if (metaModalOpen) {
        // The popup owns the keyboard while open — no tagging behind it.
        if (e.key === 'Escape' || e.key === 'p') { e.preventDefault(); closeMetaModal(); }
        return;
    }
    if (e.key === 'ArrowRight') stepImage(1);
    if (e.key === 'ArrowLeft')  stepImage(-1);
    if (e.key === ' ')  { e.preventDefault(); togglePlayPause(); }
    if (e.key === 'r')  toggleRandom();
    if (e.key === 'f')  toggleFullscreen();
    if (e.key === 'c')  toggleCaptionMode();
    if (e.key === 'i')  toggleMetaBar();
    if (e.key === 'p')  openMetaModal();
    if (e.key === 'k')  tagCurrent('keep');
    if (e.key === 'e')  tagCurrent('edit');
    if (e.key === 'd')  tagCurrent('delete');
    if (e.key === 's')  tagCurrent('skip');
});

// Save any pending caption edit if the tab is closed/hidden mid-edit
window.addEventListener('beforeunload', flushCaption);


// =========================================================================
// ComfyUI / A1111 generation metadata (Claude Opus 5 (1M context), 2026-09-05)
//
// Two surfaces: a compact chip strip pinned under the image (model/seed/steps/cfg/
// sampler/scheduler/size/LoRAs), and a popup holding the full prompt text plus
// everything else, with copy buttons on each block.
//
// All values land via textContent, never innerHTML — prompts are arbitrary text
// read off disk and routinely contain angle brackets (<lora:foo:0.8>).
// =========================================================================

let metaVisible = localStorage.getItem('slideshowMetaVisible') === '1';
let metaModalOpen = false;
let metaData = null;          // parsed metadata for the image on screen
let metaLoadedFor = null;     // base-relative filename metaData describes
let metaLoadToken = 0;        // drops out-of-order responses, as with captions

const metaBtn = document.getElementById('btn-meta');
const metaBar = document.getElementById('meta-bar');
const metaChips = document.getElementById('meta-chips');
const metaMoreBtn = document.getElementById('meta-more-btn');
const metaModal = document.getElementById('meta-modal');
const metaModalBody = document.getElementById('meta-modal-body');
const metaModalTitle = document.getElementById('meta-modal-title');
const metaCopyStatus = document.getElementById('meta-copy-status');
const metaCloseBtn = document.getElementById('meta-close-btn');

const META_CHIP_ORDER = [
    ['model', 'Model'], ['seed', 'Seed'], ['steps', 'Steps'], ['cfg', 'CFG'],
    ['sampler', 'Sampler'], ['scheduler', 'Sched'], ['denoise', 'Denoise'],
    ['size', 'Size'], ['clip_skip', 'Clip skip'], ['vae', 'VAE'],
];

const SOURCE_LABELS = { comfyui: 'ComfyUI', workflow: 'ComfyUI (workflow only)', a1111: 'A1111-style' };

function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
}

// Clipboard: over plain http navigator.clipboard is undefined; the core's copyText falls back to execCommand.
async function copyText(text, label) {
    const ok = await S.copyText(text);
    metaCopyStatus.textContent = ok ? `Copied ${label}` : `Copy failed — select manually`;
    metaCopyStatus.className = ok ? 'ok' : 'error';
    clearTimeout(copyText._timer);
    copyText._timer = setTimeout(() => { metaCopyStatus.textContent = ''; }, 2500);
}

async function loadMetadata(rel) {
    const token = ++metaLoadToken;
    metaLoadedFor = rel;
    metaData = null;
    renderMetaBar(null, /*loading=*/true);
    try {
        const res = await fetch(`/api/metadata?rel=${encodeURIComponent(rel)}`);
        if (token !== metaLoadToken) return;   // a newer image was selected
        metaData = res.ok ? await res.json() : null;
    } catch (err) {
        if (token === metaLoadToken) metaData = null;
    }
    if (token !== metaLoadToken) return;
    renderMetaBar(metaData, false);
    if (metaModalOpen) renderMetaModal();
}

function refreshMetadata() {
    if (images.length > 0 && isPiwigoItem(images[currentIndex])) {
        // Generation settings live in files on disk; a Piwigo picture has none to read.
        metaData = null; metaLoadedFor = null;
        metaChips.textContent = '';
        metaChips.appendChild(el('span', 'meta-empty', 'Piwigo picture: no generation settings'));
        metaMoreBtn.disabled = true;
        if (metaModalOpen) closeMetaModal();
        return;
    }
    if (images.length === 0) {
        // No image on screen at all — blank, not "this file has no metadata".
        metaData = null; metaLoadedFor = null;
        metaChips.textContent = '';
        metaMoreBtn.disabled = true;
        if (metaModalOpen) renderMetaModal();
        return;
    }
    if (metaVisible || metaModalOpen) loadMetadata(currentRel());
}

function renderMetaBar(data, loading) {
    metaChips.textContent = '';
    if (loading) {
        metaChips.appendChild(el('span', 'meta-empty', 'Reading metadata…'));
        metaMoreBtn.disabled = true;
        return;
    }
    if (!data || !data.available) {
        metaChips.appendChild(el('span', 'meta-empty', 'No generation metadata in this file'));
        metaMoreBtn.disabled = true;
        return;
    }
    metaMoreBtn.disabled = false;

    const summary = data.summary || {};
    for (const [key, label] of META_CHIP_ORDER) {
        if (summary[key] === undefined || summary[key] === null || summary[key] === '') continue;
        const chip = el('span', 'meta-chip');
        chip.appendChild(el('b', null, label));
        chip.appendChild(el('span', null, formatValue(key, summary[key])));
        chip.title = `${label}: ${summary[key]}`;   // full value even when truncated
        metaChips.appendChild(chip);
    }

    (data.loras || []).forEach(lora => {
        const chip = el('span', 'meta-chip meta-chip-lora' + (lora.enabled === false ? ' off' : ''));
        chip.appendChild(el('b', null, 'LoRA'));
        chip.appendChild(el('span', null, stripExt(lora.name) +
            (lora.strength !== null && lora.strength !== undefined ? ` @${lora.strength}` : '')));
        chip.title = (lora.path || lora.name) + (lora.enabled === false ? ' (bypassed)' : '');
        metaChips.appendChild(chip);
    });

    if ((data.passes || []).length > 1) {
        const chip = el('span', 'meta-chip meta-chip-passes', `${data.passes.length} sampler passes`);
        chip.title = 'Chips show the final pass — open the popup for all of them';
        metaChips.appendChild(chip);
    }
}

function stripExt(name) {
    return String(name).replace(/\.(safetensors|ckpt|pt|pth|bin|sft|gguf|onnx)$/i, '');
}

function formatValue(key, value) {
    if (key === 'model' || key === 'vae') return stripExt(value);
    if (key === 'cfg' || key === 'denoise') return Number(value).toString();
    return String(value);
}

function toggleMetaBar() {
    metaVisible = !metaVisible;
    localStorage.setItem('slideshowMetaVisible', metaVisible ? '1' : '0');
    metaBar.classList.toggle('hidden', !metaVisible);
    metaBtn.classList.toggle('active', metaVisible);
    document.body.classList.toggle('meta-on', metaVisible);
    if (metaVisible) refreshMetadata();
}

// --- Popup ---

function copyRow(labelText, value, copyLabel) {
    const row = el('div', 'meta-row');
    const head = el('div', 'meta-row-head');
    head.appendChild(el('span', 'meta-row-label', labelText));
    const btn = el('button', 'meta-copy-btn', 'Copy');
    btn.addEventListener('click', () => copyText(value, copyLabel || labelText.toLowerCase()));
    head.appendChild(btn);
    row.appendChild(head);
    row.appendChild(el('pre', 'meta-text', value));
    return row;
}

function renderMetaModal() {
    metaModalBody.textContent = '';
    metaCopyStatus.textContent = '';
    const data = metaData;

    metaModalTitle.textContent = 'Generation metadata';
    if (data && data.source) {
        metaModalTitle.textContent += ` — ${SOURCE_LABELS[data.source] || data.source}`;
    }

    if (!data || !data.available) {
        metaModalBody.appendChild(el('p', 'meta-empty',
            'This image has no embedded generation metadata. ComfyUI writes it into PNGs it '
            + 'saves; files that were cropped, converted or re-saved by another tool usually lose it.'));
        return;
    }

    if (data.prompt) metaModalBody.appendChild(copyRow('Prompt', data.prompt, 'prompt'));
    if (data.negative) metaModalBody.appendChild(copyRow('Negative prompt', data.negative, 'negative prompt'));

    const summary = data.summary || {};
    const settingsLines = [];
    const table = el('div', 'meta-table');
    for (const [key, label] of META_CHIP_ORDER) {
        if (summary[key] === undefined || summary[key] === null || summary[key] === '') continue;
        table.appendChild(el('span', 'meta-key', label));
        table.appendChild(el('span', 'meta-val', String(summary[key])));
        settingsLines.push(`${label}: ${summary[key]}`);
    }
    if (settingsLines.length) {
        const block = el('div', 'meta-row');
        const head = el('div', 'meta-row-head');
        head.appendChild(el('span', 'meta-row-label', 'Settings'));
        const btn = el('button', 'meta-copy-btn', 'Copy');
        btn.addEventListener('click', () => copyText(settingsLines.join(', '), 'settings'));
        head.appendChild(btn);
        block.appendChild(head);
        block.appendChild(table);
        metaModalBody.appendChild(block);
    }

    if ((data.loras || []).length) {
        const block = el('div', 'meta-row');
        const head = el('div', 'meta-row-head');
        head.appendChild(el('span', 'meta-row-label', `LoRAs (${data.loras.length})`));
        const btn = el('button', 'meta-copy-btn', 'Copy');
        btn.addEventListener('click', () => copyText(
            data.loras.map(l => `${l.path || l.name}${l.strength != null ? ` @ ${l.strength}` : ''}`).join('\n'),
            'LoRA list'));
        head.appendChild(btn);
        block.appendChild(head);
        const list = el('ul', 'meta-list');
        data.loras.forEach(lora => {
            let line = lora.path || lora.name;
            if (lora.strength != null) line += `  —  model ${lora.strength}`;
            if (lora.clip_strength != null) line += `, clip ${lora.clip_strength}`;
            if (lora.enabled === false) line += '  (bypassed)';
            list.appendChild(el('li', null, line));
        });
        block.appendChild(list);
        metaModalBody.appendChild(block);
    }

    // Multi-pass workflows: the strip can only show the final pass, so lay them all out.
    if ((data.passes || []).length > 1) {
        const block = el('div', 'meta-row');
        block.appendChild(el('div', 'meta-row-head')).appendChild(
            el('span', 'meta-row-label', 'Sampler passes'));
        const list = el('ul', 'meta-list');
        data.passes.forEach((pass, i) => {
            const bits = ['seed', 'steps', 'cfg', 'sampler', 'scheduler', 'denoise']
                .filter(k => pass[k] !== undefined && pass[k] !== null)
                .map(k => `${k} ${pass[k]}`);
            const item = el('li', pass.primary ? 'primary-pass' : null,
                `${i + 1}. ${pass.title || 'Sampler'} — ${bits.join(', ')}`
                + (pass.primary ? '   ← output' : ''));
            list.appendChild(item);
        });
        block.appendChild(list);
        metaModalBody.appendChild(block);
    }

    const models = data.models || {};
    const modelKeys = Object.keys(models).filter(k => (models[k] || []).length);
    if (modelKeys.length) {
        const block = el('div', 'meta-row');
        block.appendChild(el('div', 'meta-row-head')).appendChild(
            el('span', 'meta-row-label', 'Models'));
        const list = el('ul', 'meta-list');
        modelKeys.forEach(k => list.appendChild(el('li', null, `${k}: ${models[k].join(', ')}`)));
        block.appendChild(list);
        metaModalBody.appendChild(block);
    }

    // Raw blobs are fetched on demand — a full workflow graph is often hundreds of KB
    // and has no business riding along on every navigation.
    if ((data.raw_keys || []).length) {
        const block = el('div', 'meta-row');
        const head = el('div', 'meta-row-head');
        head.appendChild(el('span', 'meta-row-label', 'Raw embedded data'));
        block.appendChild(head);
        const btnRow = el('div', 'meta-raw-buttons');
        data.raw_keys.forEach(key => {
            const btn = el('button', 'meta-copy-btn', `Copy ${key}`);
            btn.addEventListener('click', async () => {
                btn.disabled = true;
                try {
                    const res = await fetch(`/api/metadata/raw?rel=${encodeURIComponent(metaLoadedFor)}`);
                    const payload = await res.json();
                    const text = (payload.raw || {})[key];
                    if (text) await copyText(text, key);
                    else { metaCopyStatus.textContent = `No ${key} data`; metaCopyStatus.className = 'error'; }
                } catch (err) {
                    metaCopyStatus.textContent = 'Could not read raw data';
                    metaCopyStatus.className = 'error';
                } finally { btn.disabled = false; }
            });
            btnRow.appendChild(btn);
        });
        block.appendChild(btnRow);
        metaModalBody.appendChild(block);
    }
}

function openMetaModal() {
    if (isPiwigo()) return;   // no generation settings to show for a Piwigo picture (DS-4)
    metaModalOpen = true;
    metaModal.classList.remove('hidden');
    stopTimer(); isPlaying = false; playPauseBtn.textContent = '⏵';   // don't advance under the popup
    if (images.length > 0 && metaLoadedFor !== currentRel()) loadMetadata(currentRel());
    else renderMetaModal();
}

function closeMetaModal() {
    metaModalOpen = false;
    metaModal.classList.add('hidden');
}

function toggleMetaModal() {
    metaModalOpen ? closeMetaModal() : openMetaModal();
}

metaBtn.addEventListener('click', toggleMetaBar);
metaMoreBtn.addEventListener('click', openMetaModal);
metaCloseBtn.addEventListener('click', closeMetaModal);
metaModal.addEventListener('click', (e) => { if (e.target === metaModal) closeMetaModal(); });

// Restore the strip's last state on load
if (metaVisible) {
    metaBar.classList.remove('hidden');
    metaBtn.classList.add('active');
    document.body.classList.add('meta-on');
}

(async function init() {
    showOverlay();   // on screen at load so it can be found, then it hides like any other time
    await loadConfig();
    await fetchFolders();
    await fetchImages();
})();
