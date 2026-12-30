import assert from 'node:assert/strict';
import { register } from 'node:module';
import { test } from 'node:test';
import {
  getMediaServerBaseUrl,
  hasMediaServer,
  initMediaServer,
  mediaUrl,
  setMediaServerBaseUrl,
  webviewSafeImageSrc,
} from '../src/lib/protocolImage.ts';

// `gridThumbUrl.ts` (via `imageSource.ts` / `thumbnail.ts`) uses Vite-style
// extensionless relative imports, which Node ESM cannot resolve directly.
// Register a tiny resolver hook so this test can import it under
// `node --test`; production code is unchanged and the hook is a no-op for
// specifiers that already carry an extension or have no sibling `.ts` file.
const extensionlessLoader = `
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export async function resolve(specifier, context, nextResolve) {
  const parent = context.parentURL || '';
  if (
    parent.startsWith('file:') &&
    (specifier.startsWith('./') || specifier.startsWith('../'))
  ) {
    const lastSegment = specifier.split('/').pop() || '';
    if (!lastSegment.includes('.')) {
      const candidate = new URL(specifier + '.ts', parent);
      if (existsSync(fileURLToPath(candidate))) {
        return { url: candidate.href, shortCircuit: true };
      }
    }
  }
  return nextResolve(specifier, context);
}
`;
register(`data:text/javascript,${encodeURIComponent(extensionlessLoader)}`);

const { gridThumbUrl } = await import('../src/lib/gridThumbUrl.ts');

const TOKEN = 'a1'.repeat(32);
const BASE_URL = `http://127.0.0.1:54321/m/${TOKEN}`;
const PHOTO_PATH = '/home/user/Downloads/photo.jpg';
const PHOTO_PATH_ENCODED = '%2Fhome%2Fuser%2FDownloads%2Fphoto.jpg';
const THUMB_PATH = '/home/user/.cache/thumbs/photo.webp';
const MTIME = 1700000000;
const SIZE = 12345;
const VERSION = `${MTIME}_${SIZE}`;

function makePhoto() {
  return {
    path: PHOTO_PATH,
    thumbnail_path: THUMB_PATH,
    metadata: {
      name: 'photo.jpg',
      modified: MTIME,
      created: MTIME,
      size: SIZE,
    },
  };
}

const globalAny = globalThis as unknown as Record<string, unknown>;

function resetState(): void {
  setMediaServerBaseUrl(null);
  delete globalAny.location;
  delete globalAny.window;
}

function setHttpOrigin(): void {
  globalAny.location = {
    protocol: 'http:',
    origin: 'http://localhost:1420',
    href: 'http://localhost:1420/',
  };
}

type InvokeCall = { cmd: string; args: unknown };

function stubTauriWindow(
  invokeImpl: (cmd: string, args?: unknown) => unknown = () => {
    throw new Error('unexpected IPC');
  },
): InvokeCall[] {
  const calls: InvokeCall[] = [];
  globalAny.window = {
    __TAURI_INTERNALS__: {
      convertFileSrc: (path: string, protocol = 'asset') =>
        `${protocol}://localhost${path}`,
      invoke: async (cmd: string, args?: unknown) => {
        calls.push({ cmd, args });
        return invokeImpl(cmd, args);
      },
      transformCallback: () => 0,
    },
  };
  return calls;
}

async function captureWarnings(run: () => Promise<void>): Promise<string[]> {
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  };
  try {
    await run();
  } finally {
    console.warn = originalWarn;
  }
  return warnings;
}

test('setMediaServerBaseUrl accepts a valid loopback base URL and strips a trailing slash', () => {
  resetState();

  setMediaServerBaseUrl(`${BASE_URL}/`);
  assert.equal(getMediaServerBaseUrl(), BASE_URL);
  assert.equal(hasMediaServer(), true);

  setMediaServerBaseUrl(null);
  assert.equal(getMediaServerBaseUrl(), null);
  assert.equal(hasMediaServer(), false);
});

test('setMediaServerBaseUrl rejects non-loopback hosts, https, missing token, and short tokens', () => {
  resetState();

  const invalid = [
    `http://localhost:54321/m/${TOKEN}`,
    `http://0.0.0.0:54321/m/${TOKEN}`,
    `http://evil.example:54321/m/${TOKEN}`,
    `https://127.0.0.1:54321/m/${TOKEN}`,
    `https://evil.example/m/${TOKEN}`,
    'http://127.0.0.1:54321/',
    'http://127.0.0.1:54321/m',
    `http://127.0.0.1:54321/${TOKEN}`,
    'http://127.0.0.1:54321/m/abc123',
    `http://127.0.0.1:54321/m/${TOKEN}/asset`,
    '',
  ];
  for (const url of invalid) {
    setMediaServerBaseUrl(url);
    assert.equal(getMediaServerBaseUrl(), null, url);
    assert.equal(hasMediaServer(), false, url);
  }

  // An invalid value never replaces a valid one already in place.
  setMediaServerBaseUrl(BASE_URL);
  setMediaServerBaseUrl(`http://evil.example/m/${TOKEN}`);
  assert.equal(getMediaServerBaseUrl(), BASE_URL);

  resetState();
});

test('mediaUrl uses loopback asset/thumb/preview routes when the base URL is set', () => {
  resetState();
  setMediaServerBaseUrl(BASE_URL);

  assert.equal(
    mediaUrl({ kind: 'original', path: PHOTO_PATH }),
    `${BASE_URL}/asset?p=${PHOTO_PATH_ENCODED}`,
  );
  // Originals never carry a version, even when mtime/size are supplied.
  assert.equal(
    mediaUrl({ kind: 'original', path: PHOTO_PATH, mtime: MTIME, size: SIZE }),
    `${BASE_URL}/asset?p=${PHOTO_PATH_ENCODED}`,
  );
  assert.equal(
    mediaUrl({ kind: 'thumb', path: PHOTO_PATH, mtime: MTIME, size: SIZE }),
    `${BASE_URL}/thumb?p=${PHOTO_PATH_ENCODED}&v=${VERSION}`,
  );
  assert.equal(
    mediaUrl({ kind: 'thumb', path: PHOTO_PATH }),
    `${BASE_URL}/thumb?p=${PHOTO_PATH_ENCODED}`,
  );
  assert.equal(
    mediaUrl({ kind: 'preview', path: PHOTO_PATH, mtime: MTIME, size: SIZE }),
    `${BASE_URL}/preview?p=${PHOTO_PATH_ENCODED}&v=${VERSION}`,
  );

  resetState();
});

test('gridThumbUrl passes the original photo.path, not thumbnail_path, to the loopback server', () => {
  resetState();
  // Even under an http origin, the media server branch takes precedence.
  setHttpOrigin();
  setMediaServerBaseUrl(BASE_URL);

  const photo = makePhoto();
  const url = gridThumbUrl(photo);
  assert.equal(url, `${BASE_URL}/thumb?p=${PHOTO_PATH_ENCODED}&v=${VERSION}`);
  assert.ok(url !== null && !url.includes('photo.webp'));
  assert.ok(url !== null && !url.includes(encodeURIComponent(THUMB_PATH)));

  resetState();
});

test('webviewSafeImageSrc returns loopback URLs as-is and maps legacy URLs onto the loopback server without IPC', async () => {
  resetState();
  // Even under an http origin, no ensure_preview_path IPC may fire.
  setHttpOrigin();
  const calls = stubTauriWindow();
  setMediaServerBaseUrl(BASE_URL);

  const loopback = `${BASE_URL}/preview?p=${PHOTO_PATH_ENCODED}&v=${VERSION}`;
  const passthrough = await webviewSafeImageSrc(loopback);
  assert.equal(passthrough.src, loopback);
  passthrough.revoke();

  const legacyThumb = `lixa-thumbnail://localhost/thumb?path=${encodeURIComponent(PHOTO_PATH)}&v=${VERSION}`;
  assert.equal(
    (await webviewSafeImageSrc(legacyThumb)).src,
    `${BASE_URL}/thumb?p=${PHOTO_PATH_ENCODED}&v=${VERSION}`,
  );

  const legacyPreview = `${legacyThumb}&kind=preview`;
  assert.equal(
    (await webviewSafeImageSrc(legacyPreview)).src,
    `${BASE_URL}/preview?p=${PHOTO_PATH_ENCODED}&v=${VERSION}`,
  );

  const legacyAsset = `asset://localhost/${encodeURIComponent(PHOTO_PATH)}`;
  assert.equal(
    (await webviewSafeImageSrc(legacyAsset)).src,
    `${BASE_URL}/asset?p=${PHOTO_PATH_ENCODED}`,
  );

  assert.deepEqual(calls, []);

  resetState();
});

test('initMediaServer fetches the base URL once and returns the cached value afterwards', async () => {
  resetState();
  const calls = stubTauriWindow((cmd) => {
    assert.equal(cmd, 'get_media_server_info');
    return { base_url: `${BASE_URL}/`, port: 54321 };
  });

  assert.equal(await initMediaServer(), BASE_URL);
  assert.equal(await initMediaServer(), BASE_URL);
  assert.equal(calls.length, 1);
  assert.equal(getMediaServerBaseUrl(), BASE_URL);

  resetState();
});

test('initMediaServer resolves null with only a generic warning on IPC failure or an invalid URL', async () => {
  resetState();
  let calls = stubTauriWindow(() => {
    throw new Error('no backend');
  });

  let warnings = await captureWarnings(async () => {
    assert.equal(await initMediaServer(), null);
    // The failed promise is cached for the session: no IPC retry spam.
    assert.equal(await initMediaServer(), null);
  });
  assert.equal(calls.length, 1);
  assert.deepEqual(warnings, [
    'Loopback media server unavailable; using legacy media transport',
  ]);
  assert.equal(hasMediaServer(), false);

  // A non-loopback base_url from the backend is rejected the same way, and
  // the warning never leaks it (or the token inside it).
  resetState();
  calls = stubTauriWindow(() => ({
    base_url: `http://evil.example:54321/m/${TOKEN}`,
    port: 54321,
  }));
  warnings = await captureWarnings(async () => {
    assert.equal(await initMediaServer(), null);
  });
  assert.equal(calls.length, 1);
  assert.deepEqual(warnings, [
    'Loopback media server unavailable; using legacy media transport',
  ]);
  assert.ok(!warnings.join(' ').includes(TOKEN));
  assert.ok(!warnings.join(' ').includes('evil.example'));
  assert.equal(hasMediaServer(), false);

  resetState();
});

test('legacy fallback without a media server keeps lixa-thumbnail:// and convertFileSrc URLs', () => {
  resetState();
  const calls = stubTauriWindow();

  assert.equal(
    mediaUrl({ kind: 'thumb', path: PHOTO_PATH, mtime: MTIME, size: SIZE }),
    `lixa-thumbnail://localhost/thumb?path=${encodeURIComponent(PHOTO_PATH)}&v=${VERSION}`,
  );
  assert.equal(
    mediaUrl({ kind: 'preview', path: PHOTO_PATH, mtime: MTIME, size: SIZE }),
    `lixa-thumbnail://localhost/thumb?path=${encodeURIComponent(PHOTO_PATH)}&v=${VERSION}&kind=preview`,
  );
  // Originals on the legacy release transport go through convertFileSrc
  // (stubbed Tauri internals; the real one needs a webview `window`).
  assert.equal(
    mediaUrl({ kind: 'original', path: PHOTO_PATH }),
    `asset://localhost${PHOTO_PATH}`,
  );
  assert.equal(
    gridThumbUrl(makePhoto()),
    `lixa-thumbnail://localhost/thumb?path=${encodeURIComponent(PHOTO_PATH)}&v=${VERSION}`,
  );
  assert.deepEqual(calls, []);

  resetState();
});

test('legacy fallback without a media server keeps Vite endpoints under an http origin', async () => {
  resetState();
  setHttpOrigin();

  assert.equal(
    mediaUrl({ kind: 'original', path: PHOTO_PATH }),
    `/__lixa_asset__?p=${PHOTO_PATH_ENCODED}`,
  );
  assert.equal(
    mediaUrl({ kind: 'thumb', path: PHOTO_PATH, mtime: MTIME, size: SIZE }),
    `/__lixa_thumb__?p=${PHOTO_PATH_ENCODED}&v=${VERSION}`,
  );
  assert.equal(
    mediaUrl({ kind: 'preview', path: PHOTO_PATH, mtime: MTIME, size: SIZE }),
    `/__lixa_thumb__?p=${PHOTO_PATH_ENCODED}&v=${VERSION}&kind=preview`,
  );

  // The http grid path still requires an absolute on-disk `.webp` thumb.
  assert.equal(gridThumbUrl({ ...makePhoto(), thumbnail_path: '' }), null);
  assert.equal(
    gridThumbUrl(makePhoto()),
    `/__lixa_thumb__?p=${encodeURIComponent(THUMB_PATH)}`,
  );

  // Dev previews still resolve the cached preview path via one IPC, then
  // stream it from the Vite thumb endpoint.
  const cachedPreview = '/home/user/.cache/previews/photo.webp';
  const calls = stubTauriWindow(() => cachedPreview);
  const legacyPreview = `lixa-thumbnail://localhost/thumb?path=${encodeURIComponent(PHOTO_PATH)}&v=${VERSION}&kind=preview`;
  const result = await webviewSafeImageSrc(legacyPreview);
  assert.equal(
    result.src,
    `/__lixa_thumb__?p=${encodeURIComponent(cachedPreview)}`,
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, 'ensure_preview_path');
  assert.deepEqual(calls[0].args, { path: PHOTO_PATH });

  resetState();
});
