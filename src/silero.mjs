import { access } from 'node:fs/promises';

const sampleRate = 16000;
const windowSize = 512;
const contextSize = 64;
const signalCount = 2;
const inputSize = windowSize + contextSize;
const windowBytes = windowSize * signalCount * 4;

export async function findSpeechGaps(decode, model, duration, { speechThreshold }) {
  const ort = await import('onnxruntime-node').catch((error) => {
    throw new Error(`ONNX Runtime を読み込めませんでした。先に setup-silero.ps1 を実行してください。\n${error.message}`);
  });
  await access(model).catch(() => {
    throw new Error('Silero モデルがありません。先に setup-silero.ps1 を実行してください。');
  });
  const session = await ort.InferenceSession.create(model, {
    executionProviders: ['cpu'], interOpNumThreads: 1, intraOpNumThreads: 1
  });
  const samples = new Float32Array(signalCount * inputSize);
  const input = new ort.Tensor('float32', samples, [signalCount, inputSize]);
  const sr = new ort.Tensor('int64', BigInt64Array.of(BigInt(sampleRate)), []);
  let state = new ort.Tensor('float32', new Float32Array(2 * signalCount * 128), [2, signalCount, 128]);
  let sample = 0;
  let gapStart = 0;
  const gaps = [];

  async function measure(window) {
    for (let signal = 0; signal < signalCount; signal++) {
      const base = signal * inputSize;
      for (let index = 0; index < windowSize; index++) {
        samples[base + contextSize + index] = window.readFloatLE((index * signalCount + signal) * 4);
      }
    }
    const { output, stateN } = await session.run({ input, sr, state });
    state = stateN;
    for (let signal = 0; signal < signalCount; signal++) {
      const base = signal * inputSize;
      samples.copyWithin(base, base + windowSize, base + inputSize);
    }
    const time = sample / sampleRate;
    // A speech indication in either signal protects this part of the original audio.
    if (output.data.some((probability) => probability >= speechThreshold)) {
      if (gapStart !== undefined && time > gapStart) gaps.push([gapStart, time]);
      gapStart = undefined;
    } else if (gapStart === undefined) {
      gapStart = time;
    }
    sample += windowSize;
  }

  try {
    await decode(async (stream) => {
      // Retain one partial window between pipe chunks, independent of input length.
      let pending = Buffer.alloc(0);
      for await (const chunk of stream) {
        const bytes = pending.length ? Buffer.concat([pending, chunk]) : chunk;
        let offset = 0;
        for (; offset + windowBytes <= bytes.length; offset += windowBytes) {
          await measure(bytes.subarray(offset, offset + windowBytes));
        }
        pending = bytes.subarray(offset);
      }
      if (pending.length) {
        const padded = Buffer.alloc(windowBytes);
        pending.copy(padded);
        await measure(padded);
      }
    });
  } finally {
    await session.release();
  }
  if (gapStart !== undefined && gapStart < duration) gaps.push([gapStart, duration]);
  return gaps;
}
