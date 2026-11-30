import { FilesetResolver, ImageEmbedder } from '@mediapipe/tasks-vision';
import { modelUrl } from './image-catalog.mjs';

const modelDigest = 'bbbb4c51a55a53905af1daec995ca1aae355046f8839bb8c9f5ce9271394bc40';
const modelSize = 4_117_670;
// MediaPipe loads its own classic Emscripten script. Bundle it as a URL, not as an ES module.
const simd = {
  wasmLoaderPath: new URL('../../node_modules/@mediapipe/tasks-vision/wasm/vision_wasm_internal.js', import.meta.url).href,
  wasmBinaryPath: new URL('../../node_modules/@mediapipe/tasks-vision/wasm/vision_wasm_internal.wasm', import.meta.url).href,
};
const standard = {
  wasmLoaderPath: new URL('../../node_modules/@mediapipe/tasks-vision/wasm/vision_wasm_nosimd_internal.js', import.meta.url).href,
  wasmBinaryPath: new URL('../../node_modules/@mediapipe/tasks-vision/wasm/vision_wasm_nosimd_internal.wasm', import.meta.url).href,
};

async function loadModel() {
  // The only cross-origin fetch is for these public, pinned weights. Images stay in the tab.
  const response = await fetch(modelUrl, { credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
    signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error('Não foi possível carregar o modelo visual.');
  const model = await response.arrayBuffer();
  const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', model))]
    .map(byte => byte.toString(16).padStart(2, '0')).join('');
  if (model.byteLength !== modelSize || digest !== modelDigest) throw new Error('O modelo visual não passou na verificação.');
  const wasm = await FilesetResolver.isSimdSupported() ? simd : standard;
  const embedder = await ImageEmbedder.createFromOptions(wasm, {
    baseOptions: { modelAssetBuffer: new Uint8Array(model), delegate: 'CPU' }, l2Normalize: true,
  });
  return async blob => {
    const bitmap = await createImageBitmap(blob);
    try {
      const { floatEmbedding } = embedder.embed(bitmap).embeddings[0] ?? {};
      if (!floatEmbedding?.length) throw new Error('Não foi possível interpretar esta imagem.');
      return Float32Array.from(floatEmbedding);
    } finally {
      bitmap.close();
    }
  };
}

let model;
export function visualEmbedder() {
  model ??= loadModel().catch(error => {
    model = undefined;
    throw error;
  });
  return model;
}
