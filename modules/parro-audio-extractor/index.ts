import { requireOptionalNativeModule } from 'expo-modules-core';

export interface ExtractedWavResult {
  uri: string;
  sampleRate: number;
  samples: number;
  durationMs: number;
}

interface ParroAudioExtractorNative {
  extractMono16kWavAsync(inputUri: string, outputUri: string): Promise<ExtractedWavResult>;
}

const NativeExtractor =
  requireOptionalNativeModule<ParroAudioExtractorNative>('ParroAudioExtractor');

export function hasNativeAudioExtractor(): boolean {
  return NativeExtractor !== null && typeof NativeExtractor.extractMono16kWavAsync === 'function';
}

export async function extractMono16kWavNative(
  inputUri: string,
  outputUri: string
): Promise<ExtractedWavResult> {
  if (!NativeExtractor) {
    throw new Error('当前运行环境未加载原生硬件抽轨模块');
  }
  return NativeExtractor.extractMono16kWavAsync(inputUri, outputUri);
}
