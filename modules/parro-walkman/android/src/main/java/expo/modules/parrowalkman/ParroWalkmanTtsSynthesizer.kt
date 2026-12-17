package expo.modules.parrowalkman

import android.content.Context
import android.media.MediaExtractor
import android.media.MediaFormat
import android.os.Bundle
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import java.io.File
import java.io.FileOutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.security.MessageDigest
import java.util.Locale
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import kotlin.math.max
import kotlin.math.roundToInt

/**
 * 离线 Android TextToSpeech -> WAV 合成与 LRU 缓存器：
 *   - 使用系统 TextToSpeech.synthesizeToFile，等待真实 UtteranceProgressListener.onDone 回调；
 *   - 落盘后通过 MediaExtractor 验证音频轨可解码且长度 > 44 字节才交给 ExoPlayer；
 *   - 缓存键包含 text / language / voiceName / rateBucket，严禁合成与播放二次加速；
 *   - 限制缓存上限（32MB / 400 文件），LRU 自动淘汰最久未用项；
 *   - 语音包缺失时返回可读中文提示，绝不静默切走付费云端 AI。
 */
internal class ParroWalkmanTtsSynthesizer(private val appContext: Context) {

  private val cacheDir = File(appContext.cacheDir, "parro_walkman_tts").apply { mkdirs() }
  private val silenceDir = File(cacheDir, "_silence").apply { mkdirs() }

  private val initMutex = Mutex()
  private val synthMutex = Mutex()
  private var tts: TextToSpeech? = null
  private var ttsReady = false

  private val pendingUtterances = ConcurrentHashMap<String, CompletableDeferred<Result<Unit>>>()

  companion object {
    private const val MAX_CACHE_BYTES: Long = 32L * 1024L * 1024L
    private const val MAX_CACHE_FILES: Int = 400
    private const val SILENCE_SAMPLE_RATE = 16000
  }

  private suspend fun ensureTtsReady(): TextToSpeech {
    if (ttsReady && tts != null) return tts!!
    return initMutex.withLock {
      if (ttsReady && tts != null) return@withLock tts!!
      val ready = CompletableDeferred<Int>()
      val instance = TextToSpeech(appContext) { status ->
        if (!ready.isCompleted) ready.complete(status)
      }
      instance.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
        override fun onStart(utteranceId: String?) = Unit

        override fun onDone(utteranceId: String?) {
          if (utteranceId != null) {
            pendingUtterances.remove(utteranceId)?.complete(Result.success(Unit))
          }
        }

        @Deprecated("Deprecated in Java")
        override fun onError(utteranceId: String?) {
          if (utteranceId != null) {
            pendingUtterances.remove(utteranceId)?.complete(
              Result.failure(IllegalStateException("TTS 合成失败"))
            )
          }
        }

        override fun onError(utteranceId: String?, errorCode: Int) {
          if (utteranceId != null) {
            pendingUtterances.remove(utteranceId)?.complete(
              Result.failure(IllegalStateException("TTS 合成错误（code=$errorCode）"))
            )
          }
        }
      })

      val status = withTimeoutOrNull(8000L) { ready.await() }
      if (status != TextToSpeech.SUCCESS) {
        try {
          instance.shutdown()
        } catch (_: Throwable) {
        }
        throw IllegalStateException("系统文字转语音（TTS）引擎初始化失败，请检查系统语音服务设置")
      }
      tts = instance
      ttsReady = true
      instance
    }
  }

  private fun localeForTag(languageTag: String): Locale {
    return when {
      languageTag.equals("en-GB", ignoreCase = true) -> Locale.UK
      languageTag.equals("en-US", ignoreCase = true) -> Locale.US
      languageTag.startsWith("zh", ignoreCase = true) -> Locale.SIMPLIFIED_CHINESE
      else -> Locale.forLanguageTag(languageTag)
    }
  }

  private fun sha256Hex(input: String): String {
    val digest = MessageDigest.getInstance("SHA-256").digest(input.toByteArray(Charsets.UTF_8))
    val sb = StringBuilder(digest.size * 2)
    for (b in digest) {
      sb.append(String.format("%02x", b))
    }
    return sb.toString()
  }

  private fun isDecodableAudioFile(file: File): Boolean {
    if (!file.exists() || file.length() <= 44L) return false
    val extractor = MediaExtractor()
    return try {
      extractor.setDataSource(file.absolutePath)
      var foundAudio = false
      for (i in 0 until extractor.trackCount) {
        val fmt = extractor.getTrackFormat(i)
        val mime = fmt.getString(MediaFormat.KEY_MIME) ?: ""
        if (mime.startsWith("audio/")) {
          foundAudio = true
          break
        }
      }
      foundAudio
    } catch (_: Throwable) {
      false
    } finally {
      try {
        extractor.release()
      } catch (_: Throwable) {
      }
    }
  }

  private fun trimLruCacheIfNeeded() {
    val files = cacheDir.listFiles { f -> f.isFile && f.name.endsWith(".wav") } ?: return
    var totalBytes = files.sumOf { it.length() }
    if (files.size <= MAX_CACHE_FILES && totalBytes <= MAX_CACHE_BYTES) return
    val sorted = files.sortedBy { it.lastModified() }
    var remainingCount = sorted.size
    for (f in sorted) {
      if (remainingCount <= MAX_CACHE_FILES - 40 && totalBytes <= (MAX_CACHE_BYTES * 8L) / 10L) {
        break
      }
      val len = f.length()
      if (f.delete()) {
        totalBytes -= len
        remainingCount -= 1
      }
    }
  }

  /**
   * 合成单条语音为本地 WAV 文件并验证可解码。
   * 注意：语速在合成阶段应用，ExoPlayer 始终以 1.0x 播放，杜绝重复加速！
   */
  suspend fun synthesizeStepToFile(
    text: String,
    languageTag: String,
    rate: Float
  ): File = withContext(Dispatchers.IO) {
    val cleanText = text.trim()
    if (cleanText.isEmpty()) {
      return@withContext ensureSilenceWav(120)
    }

    val safeRate = rate.coerceIn(0.5f, 2.0f)
    val rateBucket = (safeRate * 100f).roundToInt()

    synthMutex.withLock {
      val engine = ensureTtsReady()
      val locale = localeForTag(languageTag)
      val availability = engine.isLanguageAvailable(locale)
      if (availability == TextToSpeech.LANG_MISSING_DATA || availability == TextToSpeech.LANG_NOT_SUPPORTED) {
        val langLabel = if (languageTag.startsWith("zh", ignoreCase = true)) "中文" else "英文"
        val hint = if (languageTag.startsWith("zh", ignoreCase = true)) {
          "请在系统文字转语音设置中安装中文语音包，或切换为「只听英文」模式"
        } else {
          "请在系统文字转语音设置中安装英文语音包后重试"
        }
        throw IllegalStateException("${langLabel}系统语音包不可用，${hint}")
      }

      engine.language = locale
      val voiceName = try {
        engine.voice?.name ?: "default"
      } catch (_: Throwable) {
        "default"
      }

      val cacheKey = sha256Hex("v2|${cleanText}|${languageTag}|${voiceName}|${rateBucket}")
      val targetFile = File(cacheDir, "$cacheKey.wav")
      if (isDecodableAudioFile(targetFile)) {
        targetFile.setLastModified(System.currentTimeMillis())
        return@withLock targetFile
      }

      val tempFile = File(cacheDir, "$cacheKey.tmp.${UUID.randomUUID().toString().take(8)}.wav")
      val utteranceId = "pw_${UUID.randomUUID()}"
      val deferred = CompletableDeferred<Result<Unit>>()
      pendingUtterances[utteranceId] = deferred

      engine.setSpeechRate(safeRate)
      engine.setPitch(1.0f)
      val params = Bundle()
      val enqueueRes = engine.synthesizeToFile(cleanText, params, tempFile, utteranceId)
      if (enqueueRes != TextToSpeech.SUCCESS) {
        pendingUtterances.remove(utteranceId)
        tempFile.delete()
        throw IllegalStateException("系统语音合成入队失败（$languageTag），请重试")
      }

      val timeoutMs = max(8000L, ((5000L + cleanText.length * 420L) / max(0.5f, safeRate)).toLong())
      val result = withTimeoutOrNull(timeoutMs) { deferred.await() }
      pendingUtterances.remove(utteranceId)

      if (result == null) {
        tempFile.delete()
        throw IllegalStateException("系统语音合成超时，请检查系统文字转语音引擎状态")
      }
      result.getOrElse { err ->
        tempFile.delete()
        throw err
      }

      if (!isDecodableAudioFile(tempFile)) {
        tempFile.delete()
        throw IllegalStateException("系统合成的音频文件无法解码，请检查系统语音包完整性")
      }

      // 裁掉系统 TTS 在单字母/单词首尾填充的冗余静音，显著提升逐字母拼写与播报响应速度
      trimWavSilenceInPlace(tempFile)

      if (targetFile.exists()) targetFile.delete()
      if (!tempFile.renameTo(targetFile)) {
        tempFile.copyTo(targetFile, overwrite = true)
        tempFile.delete()
      }
      targetFile.setLastModified(System.currentTimeMillis())
      trimLruCacheIfNeeded()
      targetFile
    }
  }

  /**
   * 裁剪 16-bit PCM WAV 首尾近静音填充（保留 20ms 头部与 30ms 尾部平滑余量，不伤辅音与尾音）。
   * 若不是标准 PCM 16-bit WAV 则安全跳过，不破坏任何有效音频。
   */
  private fun trimWavSilenceInPlace(file: File) {
    try {
      val bytes = file.readBytes()
      if (bytes.size <= 44) return
      if (String(bytes, 0, 4, Charsets.US_ASCII) != "RIFF" ||
        String(bytes, 8, 4, Charsets.US_ASCII) != "WAVE"
      ) return

      var audioFormat = 0
      var numChannels = 0
      var sampleRate = 0
      var bitsPerSample = 0
      var dataOffset = -1
      var dataSize = 0

      var offset = 12
      while (offset + 8 <= bytes.size) {
        val chunkId = String(bytes, offset, 4, Charsets.US_ASCII)
        val chunkSize = ByteBuffer.wrap(bytes, offset + 4, 4).order(ByteOrder.LITTLE_ENDIAN).int
        if (chunkSize < 0 || offset + 8 + chunkSize > bytes.size) break
        if (chunkId == "fmt " && chunkSize >= 16) {
          val fmt = ByteBuffer.wrap(bytes, offset + 8, 16).order(ByteOrder.LITTLE_ENDIAN)
          audioFormat = fmt.short.toInt() and 0xFFFF
          numChannels = fmt.short.toInt() and 0xFFFF
          sampleRate = fmt.int
          fmt.int // byteRate
          fmt.short // blockAlign
          bitsPerSample = fmt.short.toInt() and 0xFFFF
        } else if (chunkId == "data") {
          dataOffset = offset + 8
          dataSize = chunkSize
          break
        }
        offset += 8 + chunkSize + (chunkSize and 1)
      }

      if (audioFormat != 1 || bitsPerSample != 16 || numChannels !in 1..2 || sampleRate <= 0 || dataOffset < 0) {
        return
      }
      val frameBytes = numChannels * 2
      val totalFrames = dataSize / frameBytes
      if (totalFrames <= 0) return

      val threshold = 260 // ~-42 dBFS：明显低于人声辅音，高于数字静音底噪
      var firstVoice = -1
      var lastVoice = -1
      val pcm = ByteBuffer.wrap(bytes, dataOffset, totalFrames * frameBytes).order(ByteOrder.LITTLE_ENDIAN)
      for (f in 0 until totalFrames) {
        var peak = 0
        for (ch in 0 until numChannels) {
          val sample = kotlin.math.abs(pcm.short.toInt())
          if (sample > peak) peak = sample
        }
        if (peak >= threshold) {
          if (firstVoice < 0) firstVoice = f
          lastVoice = f
        }
      }

      if (firstVoice < 0 || lastVoice < firstVoice) return
      val padLeadFrames = ((sampleRate * 20L) / 1000L).toInt()
      val padTailFrames = ((sampleRate * 30L) / 1000L).toInt()
      val trimStart = max(0, firstVoice - padLeadFrames)
      val trimEnd = minOf(totalFrames - 1, lastVoice + padTailFrames)
      val keptFrames = trimEnd - trimStart + 1
      val savedFrames = totalFrames - keptFrames
      val minSaveFrames = ((sampleRate * 40L) / 1000L).toInt()
      if (keptFrames <= 0 || savedFrames < minSaveFrames) return

      val newDataSize = keptFrames * frameBytes
      val header = ByteBuffer.allocate(44).order(ByteOrder.LITTLE_ENDIAN).apply {
        put("RIFF".toByteArray(Charsets.US_ASCII))
        putInt(36 + newDataSize)
        put("WAVE".toByteArray(Charsets.US_ASCII))
        put("fmt ".toByteArray(Charsets.US_ASCII))
        putInt(16)
        putShort(1)
        putShort(numChannels.toShort())
        putInt(sampleRate)
        putInt(sampleRate * frameBytes)
        putShort(frameBytes.toShort())
        putShort(16)
        put("data".toByteArray(Charsets.US_ASCII))
        putInt(newDataSize)
      }

      FileOutputStream(file).use { out ->
        out.write(header.array())
        out.write(bytes, dataOffset + trimStart * frameBytes, newDataSize)
      }
    } catch (_: Throwable) {
      // 任何异常均忽略并保留原始有效 WAV
    }
  }

  /** 生成可被 ExoPlayer 直接播放的静音 WAV（保证锁屏 Doze 下停顿精准、不断链） */
  fun ensureSilenceWav(durationMs: Int): File {
    val clampedMs = durationMs.coerceIn(50, 10000)
    val file = File(silenceDir, "silence_${clampedMs}ms.wav")
    if (file.exists() && file.length() > 44L) return file

    val sampleCount = max(1, ((clampedMs / 1000.0) * SILENCE_SAMPLE_RATE).roundToInt())
    val dataBytes = sampleCount * 2
    val header = ByteBuffer.allocate(44).order(ByteOrder.LITTLE_ENDIAN).apply {
      put("RIFF".toByteArray(Charsets.US_ASCII))
      putInt(36 + dataBytes)
      put("WAVE".toByteArray(Charsets.US_ASCII))
      put("fmt ".toByteArray(Charsets.US_ASCII))
      putInt(16) // PCM chunk size
      putShort(1) // AudioFormat = PCM
      putShort(1) // NumChannels = Mono
      putInt(SILENCE_SAMPLE_RATE)
      putInt(SILENCE_SAMPLE_RATE * 2)
      putShort(2) // BlockAlign
      putShort(16) // BitsPerSample
      put("data".toByteArray(Charsets.US_ASCII))
      putInt(dataBytes)
    }

    val tmp = File(silenceDir, "silence_${clampedMs}ms.tmp.wav")
    FileOutputStream(tmp).use { out ->
      out.write(header.array())
      val zeroBuf = ByteArray(minOf(8192, dataBytes))
      var left = dataBytes
      while (left > 0) {
        val chunk = minOf(left, zeroBuf.size)
        out.write(zeroBuf, 0, chunk)
        left -= chunk
      }
    }
    if (!tmp.renameTo(file)) {
      tmp.copyTo(file, overwrite = true)
      tmp.delete()
    }
    return file
  }

  fun clearCache() {
    cacheDir.listFiles { f -> f.isFile && f.name.endsWith(".wav") }?.forEach { it.delete() }
  }

  fun release() {
    for ((_, def) in pendingUtterances) {
      if (!def.isCompleted) {
        def.complete(Result.failure(IllegalStateException("TTS 已释放")))
      }
    }
    pendingUtterances.clear()
    try {
      tts?.stop()
      tts?.shutdown()
    } catch (_: Throwable) {
    }
    tts = null
    ttsReady = false
  }
}
