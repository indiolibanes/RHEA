import { env, InferenceSession, Tensor } from 'onnxruntime-web/wasm';
import { parseTagList, summarizeTags } from './image-catalog-analysis.mjs';

const maxModelSize = 450 * 1024 ** 2;
const edge = 448;
env.wasm.numThreads = 1;
env.wasm.wasmPaths = {
  mjs: new URL('../../node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.mjs', import.meta.url).href,
  wasm: new URL('../../node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.wasm', import.meta.url).href,
};

export async function createTagger(model, tagList) {
  if (model.size > maxModelSize || tagList.size > 2 * 1024 ** 2) throw new Error('O modelo ou o CSV excede o limite de tamanho.');
  const tags = parseTagList(await tagList.text());
  const session = await InferenceSession.create(await model.arrayBuffer(), {
    executionProviders: ['wasm'], externalData: [],
  });
  const [input] = session.inputMetadata;
  const [output] = session.outputMetadata;
  if (session.inputNames.length !== 1 || session.outputNames.length !== 1 ||
      input?.type !== 'float32' || input.shape?.length !== 4 ||
      input.shape[1] !== edge || input.shape[2] !== edge || input.shape[3] !== 3 ||
      output?.type !== 'float32' || output.shape?.length !== 2 || output.shape[1] !== tags.length) {
    await session.release();
    throw new Error('Use um modelo WD Tagger compatível e o CSV da mesma versão.');
  }
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = edge;
  const context = canvas.getContext('2d', { alpha: false, willReadFrequently: true });
  return {
    release: () => session.release(),
    async analyze(blob) {
      const bitmap = await createImageBitmap(blob);
      try {
        const scale = edge / Math.max(bitmap.width, bitmap.height);
        const width = Math.max(1, Math.round(bitmap.width * scale));
        const height = Math.max(1, Math.round(bitmap.height * scale));
        context.fillStyle = '#fff';
        context.fillRect(0, 0, edge, edge);
        context.drawImage(bitmap, Math.floor((edge - width) / 2), Math.floor((edge - height) / 2), width, height);
      } finally {
        bitmap.close();
      }
      const rgba = context.getImageData(0, 0, edge, edge).data;
      const bgr = new Float32Array(edge * edge * 3);
      for (let source = 0, target = 0; source < rgba.length; source += 4, target += 3) {
        bgr[target] = rgba[source + 2];
        bgr[target + 1] = rgba[source + 1];
        bgr[target + 2] = rgba[source];
      }
      const tensor = new Tensor('float32', bgr, [1, edge, edge, 3]);
      const result = (await session.run({ [input.name]: tensor }))[output.name];
      return summarizeTags(tags, result.data);
    },
  };
}
