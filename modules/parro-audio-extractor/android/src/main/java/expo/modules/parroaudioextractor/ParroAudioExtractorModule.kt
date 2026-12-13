package expo.modules.parroaudioextractor

import android.media.AudioFormat
import android.media.MediaCodec
import android.media.MediaExtractor
import android.media.MediaFormat
import android.net.Uri
import android.os.Build
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.BufferedOutputStream
import java.io.File
import java.io.FileOutputStream
import java.io.RandomAccessFile
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.max
import kotlin.math.min

class ParroAudioExtractorModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("ParroAudioExtractor")

    AsyncFunction("extractMono16kWavAsync") { inputUri: String, outputUri: String, promise: Promise ->
      Thread {
        try {
          val result = decodeToMono16kWav(inputUri, outputUri)
          promise.resolve(result)
        } catch (e: Throwable) {
          promise.reject("ERR_AUDIO_EXTRACT", e.message ?: "硬件抽轨失败", e)
        }
      }.start()
    }
  }

  private fun normalizePath(uriOrPath: String): String {
    val trimmed = uriOrPath.trim()
    if (trimmed.startsWith("file://")) {
      val parsed = Uri.parse(trimmed).path
      if (!parsed.isNullOrEmpty()) return parsed
      return trimmed.removePrefix("file://")
    }
    return trimmed
  }

  private fun decodeToMono16kWav(inputUri: String, outputUri: String): Map<String, Any> {
    val inPath = normalizePath(inputUri)
    val outPath = normalizePath(outputUri)
    val outFile = File(outPath)
    outFile.parentFile?.mkdirs()
    if (outFile.exists()) outFile.delete()

    val extractor = MediaExtractor()
    var codec: MediaCodec? = null
    val targetRate = 16000
    var totalOutSamples = 0L

    try {
      extractor.setDataSource(inPath)
      var audioTrack = -1
      var trackFormat: MediaFormat? = null
      var mime = ""

      for (i in 0 until extractor.trackCount) {
        val fmt = extractor.getTrackFormat(i)
        val m = fmt.getString(MediaFormat.KEY_MIME) ?: ""
        if (m.startsWith("audio/")) {
          audioTrack = i
          trackFormat = fmt
          mime = m
          break
        }
      }

      if (audioTrack < 0 || trackFormat == null) {
        throw IllegalArgumentException("媒体文件中未检测到音轨")
      }

      extractor.selectTrack(audioTrack)
      var srcRate = if (trackFormat.containsKey(MediaFormat.KEY_SAMPLE_RATE)) {
        trackFormat.getInteger(MediaFormat.KEY_SAMPLE_RATE)
      } else {
        44100
      }
      var channels = if (trackFormat.containsKey(MediaFormat.KEY_CHANNEL_COUNT)) {
        max(1, trackFormat.getInteger(MediaFormat.KEY_CHANNEL_COUNT))
      } else {
        1
      }
      var pcmEncoding = AudioFormat.ENCODING_PCM_16BIT

      val decoder = MediaCodec.createDecoderByType(mime)
      codec = decoder
      decoder.configure(trackFormat, null, null, 0)
      decoder.start()

      FileOutputStream(outFile).use { fos ->
        BufferedOutputStream(fos, 32768).use { bos ->
          // 预留 44 字节 WAV 文件头
          bos.write(ByteArray(44))

          val info = MediaCodec.BufferInfo()
          var inputDone = false
          var outputDone = false
          var phase = 0.0
          var prevMono = 0.0
          var hasPrev = false
          val writeChunk = ByteBuffer.allocate(8192).order(ByteOrder.LITTLE_ENDIAN)

          val flushChunk = {
            if (writeChunk.position() > 0) {
              bos.write(writeChunk.array(), 0, writeChunk.position())
              writeChunk.clear()
            }
          }

          while (!outputDone) {
            if (!inputDone) {
              val inIdx = decoder.dequeueInputBuffer(10_000)
              if (inIdx >= 0) {
                val inBuf = decoder.getInputBuffer(inIdx)
                if (inBuf != null) {
                  inBuf.clear()
                  val sampleSize = extractor.readSampleData(inBuf, 0)
                  if (sampleSize < 0) {
                    decoder.queueInputBuffer(
                      inIdx,
                      0,
                      0,
                      0L,
                      MediaCodec.BUFFER_FLAG_END_OF_STREAM
                    )
                    inputDone = true
                  } else {
                    val pts = extractor.sampleTime
                    decoder.queueInputBuffer(inIdx, 0, sampleSize, max(0L, pts), 0)
                    extractor.advance()
                  }
                }
              }
            }

            val outIdx = decoder.dequeueOutputBuffer(info, 10_000)
            when {
              outIdx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED -> {
                val newFmt = decoder.outputFormat
                if (newFmt.containsKey(MediaFormat.KEY_SAMPLE_RATE)) {
                  srcRate = max(8000, newFmt.getInteger(MediaFormat.KEY_SAMPLE_RATE))
                }
                if (newFmt.containsKey(MediaFormat.KEY_CHANNEL_COUNT)) {
                  channels = max(1, newFmt.getInteger(MediaFormat.KEY_CHANNEL_COUNT))
                }
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N &&
                  newFmt.containsKey(MediaFormat.KEY_PCM_ENCODING)
                ) {
                  pcmEncoding = newFmt.getInteger(MediaFormat.KEY_PCM_ENCODING)
                }
              }
              outIdx >= 0 -> {
                val outBuf = decoder.getOutputBuffer(outIdx)
                if (outBuf != null && info.size > 0) {
                  outBuf.position(info.offset)
                  outBuf.limit(info.offset + info.size)
                  outBuf.order(ByteOrder.LITTLE_ENDIAN)

                  val step = srcRate.toDouble() / targetRate.toDouble()
                  if (pcmEncoding == AudioFormat.ENCODING_PCM_FLOAT) {
                    val floatBuf = outBuf.asFloatBuffer()
                    val frames = floatBuf.remaining() / channels
                    for (f in 0 until frames) {
                      var sum = 0.0
                      for (c in 0 until channels) {
                        sum += floatBuf.get().toDouble() * 32767.0
                      }
                      val mono = sum / channels
                      if (!hasPrev) {
                        prevMono = mono
                        hasPrev = true
                      }
                      while (phase <= 1.0) {
                        val interp = prevMono + (mono - prevMono) * phase
                        val clamped = max(-32768.0, min(32767.0, interp)).toInt().toShort()
                        if (writeChunk.remaining() < 2) flushChunk()
                        writeChunk.putShort(clamped)
                        totalOutSamples += 1L
                        phase += step
                      }
                      phase -= 1.0
                      prevMono = mono
                    }
                  } else {
                    val shortBuf = outBuf.asShortBuffer()
                    val frames = shortBuf.remaining() / channels
                    for (f in 0 until frames) {
                      var sum = 0.0
                      for (c in 0 until channels) {
                        sum += shortBuf.get().toDouble()
                      }
                      val mono = sum / channels
                      if (!hasPrev) {
                        prevMono = mono
                        hasPrev = true
                      }
                      while (phase <= 1.0) {
                        val interp = prevMono + (mono - prevMono) * phase
                        val clamped = max(-32768.0, min(32767.0, interp)).toInt().toShort()
                        if (writeChunk.remaining() < 2) flushChunk()
                        writeChunk.putShort(clamped)
                        totalOutSamples += 1L
                        phase += step
                      }
                      phase -= 1.0
                      prevMono = mono
                    }
                  }
                }
                decoder.releaseOutputBuffer(outIdx, false)
                if ((info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) {
                  outputDone = true
                }
              }
            }
          }
          flushChunk()
          bos.flush()
        }
      }
    } finally {
      try {
        codec?.stop()
      } catch (_: Throwable) {}
      try {
        codec?.release()
      } catch (_: Throwable) {}
      try {
        extractor.release()
      } catch (_: Throwable) {}
    }

    val dataBytes = totalOutSamples * 2L
    writeWavHeader(outFile, dataBytes, targetRate, 1, 16)
    val durationMs = (totalOutSamples * 1000L) / targetRate.toLong()

    return mapOf(
      "uri" to Uri.fromFile(outFile).toString(),
      "sampleRate" to targetRate,
      "samples" to totalOutSamples.toDouble(),
      "durationMs" to durationMs.toDouble()
    )
  }

  private fun writeWavHeader(
    file: File,
    dataBytes: Long,
    sampleRate: Int,
    channels: Int,
    bitsPerSample: Int
  ) {
    val byteRate = sampleRate * channels * (bitsPerSample / 8)
    val blockAlign = (channels * (bitsPerSample / 8)).toShort()
    val riffChunkSize = (36L + dataBytes).coerceAtMost(0xFFFFFFFFL).toInt()
    val subChunk2Size = dataBytes.coerceAtMost(0xFFFFFFFFL).toInt()

    val header = ByteBuffer.allocate(44).order(ByteOrder.LITTLE_ENDIAN)
    header.put("RIFF".toByteArray(Charsets.US_ASCII))
    header.putInt(riffChunkSize)
    header.put("WAVE".toByteArray(Charsets.US_ASCII))
    header.put("fmt ".toByteArray(Charsets.US_ASCII))
    header.putInt(16) // PCM chunk size
    header.putShort(1) // AudioFormat = 1 (PCM)
    header.putShort(channels.toShort())
    header.putInt(sampleRate)
    header.putInt(byteRate)
    header.putShort(blockAlign)
    header.putShort(bitsPerSample.toShort())
    header.put("data".toByteArray(Charsets.US_ASCII))
    header.putInt(subChunk2Size)

    RandomAccessFile(file, "rw").use { raf ->
      raf.seek(0)
      raf.write(header.array())
    }
  }
}
