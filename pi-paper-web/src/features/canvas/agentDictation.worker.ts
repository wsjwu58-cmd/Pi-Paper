import { env, pipeline } from '@huggingface/transformers'
import wasm from 'onnxruntime-web/ort-wasm-simd-threaded.wasm?url'
import config from 'sts-whisper-tiny/models/Xenova/whisper-tiny/config.json?url&no-inline'
import generation from 'sts-whisper-tiny/models/Xenova/whisper-tiny/generation_config.json?url&no-inline'
import processor from 'sts-whisper-tiny/models/Xenova/whisper-tiny/preprocessor_config.json?url&no-inline'
import tokenizer from 'sts-whisper-tiny/models/Xenova/whisper-tiny/tokenizer.json?url'
import tokenizerConfig from 'sts-whisper-tiny/models/Xenova/whisper-tiny/tokenizer_config.json?url'
import encoder from 'sts-whisper-tiny/models/Xenova/whisper-tiny/onnx/encoder_model_quantized.onnx?url'
import decoder from 'sts-whisper-tiny/models/Xenova/whisper-tiny/onnx/decoder_model_merged_quantized.onnx?url'

// Only read assets shipped with this build. Never consult a remote model hub.
const files = new Map(Object.entries({
  'config.json': config,
  'generation_config.json': generation,
  'preprocessor_config.json': processor,
  'tokenizer.json': tokenizer,
  'tokenizer_config.json': tokenizerConfig,
  'onnx/encoder_model_quantized.onnx': encoder,
  'onnx/decoder_model_merged_quantized.onnx': decoder,
}).map(([file, asset]) => ['/models/Xenova/whisper-tiny/' + file, asset]))
env.allowRemoteModels = false
env.allowLocalModels = true
env.localModelPath = '/models/'
env.useBrowserCache = false
env.useWasmCache = false
env.fetch = async input => {
  const url = files.get(String(input))
  return url ? fetch(url, { redirect: 'error' }) : new Response(null, { status: 404 })
}

async function load() {
  const runtime = env.backends.onnx.wasm
  if (!runtime) throw new Error('WASM unavailable')
  runtime.numThreads = 1
  runtime.wasmPaths = {}
  runtime.wasmBinary = await (await fetch(wasm, { redirect: 'error' })).arrayBuffer()
  return pipeline('automatic-speech-recognition', 'Xenova/whisper-tiny', {
    dtype: 'q8', device: 'wasm', local_files_only: true,
  })
}

const recognizer = load()
function failed() { self.postMessage({ error: true }) }
void recognizer.catch(failed)
self.onmessage = async ({ data }: MessageEvent<{ samples: Float32Array; language: 'zh' | 'en' }>) => {
  try {
    const transcribe = await recognizer
    const result = await transcribe(data.samples, {
      language: data.language, task: 'transcribe', chunk_length_s: 28, stride_length_s: 3,
    })
    self.postMessage({ text: (Array.isArray(result) ? result[0] : result)?.text?.trim() ?? '' })
  } catch { failed() }
}
