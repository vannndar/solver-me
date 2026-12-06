
import { detectScreenshot } from './solver-image.mjs';

self.onmessage = ({ data: pixels }) => {
  try { self.postMessage({ detection: detectScreenshot(pixels) }); }
  catch { self.postMessage({ error: 'Gambar tidak dapat dibaca. Coba screenshot lain atau isi manual.' }); }
};
