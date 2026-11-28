import { env, pipeline } from '@huggingface/transformers';

env.allowLocalModels = false;
env.useBrowserCache = true;

const MODELS = {
  tiny: 'Xenova/whisper-tiny',
  base: 'Xenova/whisper-base',
};

let current = null;

function report(payload) {
  self.postMessage(payload);
}

async function pickDevice() {
  try {
    if (!navigator.gpu) return 'wasm';
    const adapter = await Promise.race([
      navigator.gpu.requestAdapter(),
      new Promise((resolve) => setTimeout(() => resolve(null), 2500)),
    ]);
    return adapter ? 'webgpu' : 'wasm';
  } catch {
    return 'wasm';
  }
}

async function makeTranscriber(modelId, device) {
  if (!self.crossOriginIsolated) {
    env.backends.onnx.wasm.numThreads = 1;
  }
  return pipeline('automatic-speech-recognition', modelId, {
    dtype: device === 'webgpu' ? 'fp32' : 'q8',
    device,
    progress_callback: (progress) => {
      if (progress.status === 'progress' && progress.total) {
        report({
          type: 'progress',
          ratio: progress.loaded / progress.total,
          detail: progress.file || progress.status,
        });
      } else if (progress.status) {
        report({ type: 'progress', detail: progress.status });
      }
    },
  });
}

self.onmessage = async (event) => {
  const { samples, language, model } = event.data;
  const modelId = MODELS[model] || MODELS.tiny;
  try {
    let device = await pickDevice();
    if (!current || current.modelId !== modelId || current.device !== device) {
      try {
        current = { modelId, device, pipe: await makeTranscriber(modelId, device) };
      } catch (error) {
        if (device === 'webgpu') {
          device = 'wasm';
          current = { modelId, device, pipe: await makeTranscriber(modelId, device) };
        } else {
          throw error;
        }
      }
    }
    report({ type: 'progress', detail: `whisper ${modelId} · ${current.device}` });
    const audio = new Float32Array(samples);
    let output;
    try {
      output = await current.pipe(audio, {
        language,
        task: 'transcribe',
        return_timestamps: 'word',
        chunk_length_s: 30,
        stride_length_s: 5,
      });
    } catch {
      output = await current.pipe(audio, {
        language,
        task: 'transcribe',
        return_timestamps: true,
        chunk_length_s: 30,
        stride_length_s: 5,
      });
    }
    report({
      type: 'result',
      device: current.device,
      text: output.text || '',
      chunks: (output.chunks || []).map((chunk) => ({
        text: chunk.text || '',
        timestamp: chunk.timestamp || [null, null],
      })),
    });
  } catch (error) {
    report({ type: 'error', message: error?.message || String(error) });
  }
};
