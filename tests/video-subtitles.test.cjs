// node --test tests/video-subtitles.test.cjs
// Use the installed Expo multipart encoder. Substitute only the phone and remote services.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const ts = require('typescript');

function load(path, imports = {}, globals = {}) {
  const { outputText } = ts.transpileModule(readFileSync(path, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  const resolve = key => {
    if (!(key in imports)) throw Error('Missing test import ' + key);
    return imports[key];
  };
  new Function('exports', 'require', ...Object.keys(globals), outputText)(exports, resolve, ...Object.values(globals));
  return exports;
}

const winter = 'node_modules/expo/src/winter/';
const { installFormDataPatch } = load(winter + 'FormData.ts');
const { convertFormDataAsync } = load(winter + 'fetch/convertFormData.ts', {
  '../../utils/blobUtils': { blobToArrayBufferAsync: blob => blob.arrayBuffer() },
});
class NativeFormData { _parts = []; }
installFormDataPatch(NativeFormData);
const studio = 'src/features/ext-miraa-studio/';

function fixture({ native = true, status = 200, settings = {}, duration = 3 } = {}) {
  const files = new Map();
  class File {
    constructor(...parts) {
      this.uri = parts.join('/');
      this.name = parts.at(-1).split('/').at(-1);
      this.type = this.name.endsWith('.wav') ? 'audio/wav' : 'video/mp4';
    }
    get exists() { return files.has(this.uri); }
    get size() { return files.get(this.uri)?.length; }
    async write(bytes) { files.set(this.uri, bytes); }
    async bytes() { return files.get(this.uri); }
    delete() { files.delete(this.uri); }
  }
  let clock = 0;
  const requests = [];
  const mediaUri = 'file:///local/movie.mp4';
  files.set(mediaUri, Buffer.from('test video'));
  const ai = { apiKey: 'test', baseUrl: 'https://example.invalid/v1', sttModel: 'whisper-1', ...settings };
  const { generateAiSubtitlesWithLocalVad } = load(studio + 'vadSubtitlePipeline.ts', {
    'react-native': { Platform: { OS: 'android' } },
    'expo-file-system': { File, Paths: { cache: 'file:///cache' } },
    './textUtils': load(studio + 'textUtils.ts'),
    '@features/ext-ai-coach/aiSettings': {
      loadAiCoachSettings: async () => ai,
      createAiClientFromSettings: () => ({ chatJson: async () => ({ translations: Array(6).fill('你好') }) }),
    },
    '../../../modules/parro-audio-extractor': {
      hasNativeAudioExtractor: () => native,
      extractMono16kWavNative: async (src, dest) => {
        assert.equal(src, mediaUri);
        const wav = Buffer.alloc(44 + 32000 * duration);
        for (let i = 44; i < wav.length; i += 2) wav.writeInt16LE(4000 * Math.sin(i / 10), i);
        files.set(dest, wav);
        return { samples: duration * 16000 };
      },
    },
  }, {
    FormData: NativeFormData,
    Date: class extends Date { static now() { return clock; } },
    setTimeout: (fn, ms) => {
      if (ms > 400) return setTimeout(fn, ms);
      clock += ms;
      queueMicrotask(fn);
    },
    fetch: async (endpoint, init) => {
      const { body, boundary } = await convertFormDataAsync(init.body);
      const form = await new Response(body, {
        headers: { 'Content-Type': 'multipart/form-data; boundary=' + boundary },
      }).formData();
      const file = form.get('file');
      requests.push({ endpoint, model: form.get('model'), type: file.type, bytes: Buffer.from(await file.arrayBuffer()) });
      return Response.json({ text: '<|en|>Hello!' }, { status: Array.isArray(status) ? status[requests.length - 1] : status });
    },
  });
  return { requests, files, run: opts => generateAiSubtitlesWithLocalVad({ mediaUri, ...opts }) };
}

test('Android video sends real WAV bytes through Expo and persists bilingual cues', async () => {
  const { run, requests, files } = fixture();
  let last;
  const cues = await run({ onPartialCues: rows => { last = rows; } });
  assert.equal(requests.length, 1);
  const { bytes, type, model, endpoint } = requests[0];
  assert.equal(endpoint, 'https://example.invalid/v1/audio/transcriptions');
  assert.equal(model, 'whisper-1');
  assert.equal(type, 'audio/wav');
  assert.equal(bytes.toString('ascii', 0, 4), 'RIFF');
  assert.equal(bytes.readUInt32LE(24), 16000);
  assert.equal(bytes.readUInt32LE(40), 96000);
  assert.equal(cues[0].enText, 'Hello!');
  assert.equal(cues[0].zhText, '你好');
  assert.equal(cues[0].endMs, 3000);
  assert.deepEqual(last, cues);
  assert.equal(files.size, 1);
});

test('missing native module uses a readable media file', async () => {
  const { run, requests } = fixture({ native: false });
  await run();
  assert.equal(requests[0].bytes.toString(), 'test video');
});

test('authentication failure is reported without retrying alternate models', async () => {
  const { run, requests, files } = fixture({ status: 401, settings: { baseUrl: 'https://api.siliconflow.cn/v1' } });
  await assert.rejects(run(), /401/);
  assert.equal(requests.length, 1);
  assert.equal(files.size, 1);
});

test('concurrent workers save in order and retain successful segments after one failed request', async () => {
  const { run, files } = fixture({ duration: 22, status: [200, 422, 200] });
  let writing = false;
  let last, failure;
  const cues = await run({
    onIncomplete: (count, message) => { failure = { count, message }; },
    onPartialCues: async rows => {
      assert.equal(writing, false);
      writing = true;
      await new Promise(resolve => setTimeout(resolve, 5));
      last = rows;
      writing = false;
    },
  });
  assert.equal(failure.count, 1);
  assert.match(failure.message, /422/);
  assert.deepEqual(last, cues);
  assert.deepEqual(cues.map(row => row.index), [0, 1]);
  assert.ok(cues.every(row => row.zhText));
  assert.ok(cues[0].endMs <= cues[1].startMs);
  assert.equal(files.size, 1);
});

test('a storage failure is distinct from a transcription error', async () => {
  const { run } = fixture();
  await assert.rejects(run({ onPartialCues() { throw Error('disk full'); } }), /字幕保存失败.*disk full/);
});

test('abort after first preview skips translation and final writes', async () => {
  const { run, files } = fixture();
  const signal = { cancelled: false };
  let saves = 0;
  const cues = await run({ signal, onPartialCues() {
    saves++;
    signal.cancelled = true;
  } });
  assert.equal(saves, 1);
  assert.deepEqual(cues, []);
  assert.equal(files.size, 1);
});

test('SiliconFlow accepts the configured model shorthand as the canonical SenseVoice ID', async () => {
  for (const sttModel of ['FunAudiollM', 'SenseVoiceSmall', 'funaudiollm/sensevoicesmall', 'FunAudioLLM/SenseVoiceSmall']) {
    const { run, requests } = fixture({ settings: { baseUrl: 'https://api.siliconflow.cn/v1', sttModel } });
    await run();
    assert.equal(requests.length, 1);
    assert.equal(requests[0].endpoint, 'https://api.siliconflow.cn/v1/audio/transcriptions');
    assert.equal(requests[0].model, 'FunAudioLLM/SenseVoiceSmall');
    assert.equal(requests[0].bytes.toString('ascii', 8, 12), 'WAVE');
  }
});

test('SiliconFlow preserves TeleSpeech and retries a rejected model with SenseVoice', async () => {
  const settings = { baseUrl: 'https://api.siliconflow.cn/v1/', sttModel: 'TeleAI/TeleSpeechASR' };
  const { run, requests } = fixture({ settings, status: [400, 200] });
  await run();
  assert.deepEqual(requests.map(r => r.model), ['TeleAI/TeleSpeechASR', 'FunAudioLLM/SenseVoiceSmall']);
});

test('SiliconFlow waits through rate limits and recovers server errors on the same slice', async () => {
  const {run,requests} = fixture({status:[429, 503, 200], settings:{baseUrl:'https://api.siliconflow.cn/v1'}});
  const events=[];
  const rows=await run({onProgress: msg => events.push(msg)});
  assert.equal(rows.length,1);
  assert.equal(requests.length,3);
  assert.deepEqual(requests[0].bytes,requests[2].bytes);
  assert.ok(events.some(msg => msg.includes('429')));
});

test('resume fills a hole and missing translations without billing successful segments again', async () => {
  const {run, requests} = fixture({duration:22});
  const original=await run();
  const previousCues=[{...original[0], zhText:undefined}, {...original[2],index:1}];
  requests.length=0;
  const result=await run({previousCues});
  assert.equal(requests.length,1);
  assert.deepEqual(result.map(c=>c.startMs),original.map(c=>c.startMs));
  assert.equal(result[2].id,original[2].id);
  assert.ok(result.every(c=>c.zhText));
  await run({previousCues:result});
  assert.equal(requests.length,1);
  await assert.rejects(run({previousCues:[{...original[0],id:'srt_123'}]}),/手动/);
  await assert.rejects(run({previousCues:[{...original[0],startMs:3}]}),/不匹配/);
});

test('7 intermittent failures in a long video do not lose the rest of its 197 chunks', async () => {
  const status = Array(204).fill(200);
  for(let i=0;i<7;i++) status[i*2+1]=429;
  const {run, requests}=fixture({duration:1576,status,settings:{baseUrl:'https://api.siliconflow.cn/v1'}});
  let saves=0;
  const rows=await run({onPartialCues:()=>{saves++}});
  assert.equal(requests.length,204);
  assert.equal(rows.length,197);
  assert.ok(saves<60);
});
