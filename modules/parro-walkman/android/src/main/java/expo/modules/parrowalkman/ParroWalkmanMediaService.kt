package expo.modules.parrowalkman

import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import androidx.annotation.OptIn
import androidx.core.content.ContextCompat
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.ForwardingPlayer
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.session.MediaSession
import androidx.media3.session.MediaSessionService
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancelChildren
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import java.util.concurrent.CopyOnWriteArraySet
import kotlin.math.max

internal data class NativeWalkmanStep(
  val kind: String, // "en" | "spell_letter" | "pause" | "zh"
  val text: String,
  val language: String,
  val rate: Float,
  val durationMs: Int,
  val letterIndex: Int,
  val reason: String
)

internal data class NativeWalkmanWord(
  val wordId: String,
  val spelling: String,
  val zhText: String,
  val steps: List<NativeWalkmanStep>
)

internal data class NativeWalkmanState(
  val status: String = "idle", // idle | loading | playing | paused | finished | error
  val phase: String = "idle",  // idle | en | spell | pause | zh
  val index: Int = 0,
  val total: Int = 0,
  val wordId: String? = null,
  val stepIndex: Int = 0,
  val spellLetterIndex: Int = -1,
  val sleepRemainingMs: Long? = null,
  val error: String? = null
) {
  fun toMap(): Map<String, Any?> = mapOf(
    "status" to status,
    "phase" to phase,
    "index" to index,
    "total" to total,
    "wordId" to wordId,
    "stepIndex" to stepIndex,
    "spellLetterIndex" to spellLetterIndex,
    "sleepRemainingMs" to sleepRemainingMs?.toDouble(),
    "error" to error
  )
}

/**
 * 进程级单例随身听后台控制器：
 *   - 持有唯一词队列、ExoPlayer（自动音频焦点 + 耳机拔出暂停 + LOCAL wake lock）、
 *     离线 TTS 合成预取器与睡眠定时器；
 *   - 通过词级 ForwardingPlayer 接入 Media3 MediaSessionService，
 *     锁屏和通知栏的「上一首 / 下一首」严格对应「上一词 / 下一词」，不唤醒 React 页面即可跨词续播。
 */
@OptIn(UnstableApi::class)
internal object ParroWalkmanRuntime {

  private const val NEXT_WORD_GAP_MS = 650
  private const val EXTRA_STEP_INDEX = "pw_step_index"
  private const val EXTRA_PHASE = "pw_phase"
  private const val EXTRA_LETTER_INDEX = "pw_letter_index"

  private val mainHandler = Handler(Looper.getMainLooper())
  private val ioScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

  private var appContext: Context? = null
  private var synthesizer: ParroWalkmanTtsSynthesizer? = null
  private var exoPlayer: ExoPlayer? = null
  private var forwardingPlayer: ForwardingPlayer? = null
  private var boundService: ParroWalkmanMediaService? = null

  private var queueTitle: String = "单词听读"
  private var words: List<NativeWalkmanWord> = emptyList()
  private var autoAdvance: Boolean = true
  private var loop: Boolean = true
  private var backgroundEnabled: Boolean = true

  private var sessionToken: Long = 0L
  private var userManuallyPaused: Boolean = false
  private var activeLoadJob: Job? = null
  private var prefetchJob: Job? = null

  private var sleepDeadlineElapsedMs: Long? = null
  private var sleepRunnable: Runnable? = null

  private var state: NativeWalkmanState = NativeWalkmanState()
  private val listeners = CopyOnWriteArraySet<(NativeWalkmanState) -> Unit>()

  fun addListener(listener: (NativeWalkmanState) -> Unit) {
    listeners.add(listener)
    listener(state)
  }

  fun removeListener(listener: (NativeWalkmanState) -> Unit) {
    listeners.remove(listener)
  }

  fun getState(): NativeWalkmanState = state

  fun isBackgroundEnabled(): Boolean = backgroundEnabled

  private fun emit(newState: NativeWalkmanState) {
    state = newState
    for (listener in listeners) {
      try {
        listener(newState)
      } catch (_: Throwable) {
      }
    }
  }

  private fun runOnMain(block: () -> Unit) {
    if (Looper.myLooper() == Looper.getMainLooper()) {
      block()
    } else {
      mainHandler.post(block)
    }
  }

  fun ensureInitialized(context: Context) {
    val app = context.applicationContext
    if (appContext == null) {
      appContext = app
    }
    if (synthesizer == null) {
      synthesizer = ParroWalkmanTtsSynthesizer(app)
    }
    if (exoPlayer == null) {
      val audioAttrs = AudioAttributes.Builder()
        .setUsage(C.USAGE_MEDIA)
        .setContentType(C.AUDIO_CONTENT_TYPE_SPEECH)
        .build()
      val player = ExoPlayer.Builder(app)
        .setAudioAttributes(audioAttrs, /* handleAudioFocus = */ true)
        .setHandleAudioBecomingNoisy(true)
        .build()
      player.setWakeMode(C.WAKE_MODE_LOCAL)
      player.addListener(playerListener)
      exoPlayer = player
      forwardingPlayer = createWordForwardingPlayer(player)
    }
  }

  fun attachService(service: ParroWalkmanMediaService): Player {
    ensureInitialized(service.applicationContext)
    boundService = service
    return forwardingPlayer!!
  }

  fun detachService(service: ParroWalkmanMediaService) {
    if (boundService === service) {
      boundService = null
    }
  }

  private fun currentWordMetadata(): MediaMetadata {
    val word = words.getOrNull(state.index)
    val title = word?.spelling?.ifBlank { queueTitle } ?: queueTitle
    val subtitle = word?.zhText?.ifBlank { "Parro 单词随身听" } ?: "Parro 单词随身听"
    return MediaMetadata.Builder()
      .setTitle(title)
      .setDisplayTitle(title)
      .setArtist(subtitle)
      .setAlbumTitle(queueTitle)
      .build()
  }

  private fun createWordForwardingPlayer(inner: ExoPlayer): ForwardingPlayer {
    return object : ForwardingPlayer(inner) {
      override fun getAvailableCommands(): Player.Commands {
        return super.getAvailableCommands().buildUpon()
          .add(COMMAND_PLAY_PAUSE)
          .add(COMMAND_SEEK_TO_NEXT)
          .add(COMMAND_SEEK_TO_NEXT_MEDIA_ITEM)
          .add(COMMAND_SEEK_TO_PREVIOUS)
          .add(COMMAND_SEEK_TO_PREVIOUS_MEDIA_ITEM)
          .add(COMMAND_STOP)
          .add(COMMAND_GET_CURRENT_MEDIA_ITEM)
          .add(COMMAND_GET_METADATA)
          .build()
      }

      override fun isCommandAvailable(command: Int): Boolean {
        return when (command) {
          COMMAND_PLAY_PAUSE,
          COMMAND_SEEK_TO_NEXT,
          COMMAND_SEEK_TO_NEXT_MEDIA_ITEM,
          COMMAND_SEEK_TO_PREVIOUS,
          COMMAND_SEEK_TO_PREVIOUS_MEDIA_ITEM,
          COMMAND_STOP,
          COMMAND_GET_CURRENT_MEDIA_ITEM,
          COMMAND_GET_METADATA -> true
          else -> super.isCommandAvailable(command)
        }
      }

      override fun hasNextMediaItem(): Boolean {
        return words.isNotEmpty() && (loop || state.index + 1 < words.size)
      }

      override fun hasPreviousMediaItem(): Boolean {
        return words.isNotEmpty() && (loop || state.index > 0)
      }

      override fun getMediaMetadata(): MediaMetadata = currentWordMetadata()

      override fun play() {
        userManuallyPaused = false
        playCurrent()
      }

      override fun pause() {
        pauseInternal(manual = true)
      }

      override fun setPlayWhenReady(playWhenReady: Boolean) {
        if (playWhenReady) {
          userManuallyPaused = false
          playCurrent()
        } else {
          pauseInternal(manual = true)
        }
      }

      override fun seekToNext() {
        nextWord()
      }

      override fun seekToNextMediaItem() {
        nextWord()
      }

      override fun seekToPrevious() {
        prevWord()
      }

      override fun seekToPreviousMediaItem() {
        prevWord()
      }

      override fun stop() {
        stopPlayback()
      }
    }
  }

  private val playerListener = object : Player.Listener {
    override fun onMediaItemTransition(mediaItem: MediaItem?, reason: Int) {
      if (state.status != "playing") return
      val extras = mediaItem?.mediaMetadata?.extras ?: return
      val stepIdx = extras.getInt(EXTRA_STEP_INDEX, state.stepIndex)
      val phase = extras.getString(EXTRA_PHASE, state.phase)
      val letterIdx = extras.getInt(EXTRA_LETTER_INDEX, -1)
      emit(
        state.copy(
          phase = phase,
          stepIndex = stepIdx,
          spellLetterIndex = letterIdx
        )
      )
    }

    override fun onPlayWhenReadyChanged(playWhenReady: Boolean, reason: Int) {
      // ExoPlayer 因音频焦点丢失或耳机拔出自动暂停时，同步更新为 paused，绝不让手动暂停被焦点恢复唤醒
      if (!playWhenReady && state.status == "playing") {
        if (reason == Player.PLAY_WHEN_READY_CHANGE_REASON_AUDIO_FOCUS_LOSS ||
          reason == Player.PLAY_WHEN_READY_CHANGE_REASON_AUDIO_BECOMING_NOISY
        ) {
          userManuallyPaused = true
          sessionToken += 1
          activeLoadJob?.cancel()
          exoPlayer?.playWhenReady = false
          emit(state.copy(status = "paused", phase = "idle"))
        }
      } else if (playWhenReady && userManuallyPaused) {
        exoPlayer?.playWhenReady = false
      }
    }

    override fun onPlaybackStateChanged(playbackState: Int) {
      if (playbackState == Player.STATE_ENDED && state.status == "playing") {
        handleWordPlaybackCompleted(sessionToken)
      }
    }

    override fun onPlayerError(error: PlaybackException) {
      if (state.status == "playing") {
        sessionToken += 1
        activeLoadJob?.cancel()
        emit(
          state.copy(
            status = "error",
            phase = "idle",
            error = "音频播放失败：${error.message ?: "请重试"}"
          )
        )
      }
    }
  }

  fun setQueue(
    context: Context,
    title: String,
    nextWords: List<NativeWalkmanWord>,
    initialIndex: Int,
    initialStepIndex: Int,
    preservePlaying: Boolean
  ) = runOnMain {
    ensureInitialized(context)
    queueTitle = title.ifBlank { "单词听读" }
    val wasPlaying = state.status == "playing"
    words = nextWords

    if (nextWords.isEmpty()) {
      sessionToken += 1
      activeLoadJob?.cancel()
      prefetchJob?.cancel()
      exoPlayer?.stop()
      exoPlayer?.clearMediaItems()
      emit(
        NativeWalkmanState(
          status = "idle",
          phase = "idle",
          index = 0,
          total = 0,
          wordId = null,
          stepIndex = 0,
          spellLetterIndex = -1,
          sleepRemainingMs = currentSleepRemainingMs(),
          error = null
        )
      )
      return@runOnMain
    }

    val safeIndex = initialIndex.coerceIn(0, nextWords.lastIndex)
    val word = nextWords[safeIndex]
    val safeStep = initialStepIndex.coerceIn(0, max(0, word.steps.lastIndex))

    if (preservePlaying && wasPlaying && word.wordId == state.wordId) {
      // 同步热更新命中当前词：原地修正下标与总数，不打断正在朗读的词
      emit(
        state.copy(
          index = safeIndex,
          total = nextWords.size,
          wordId = word.wordId
        )
      )
      schedulePrefetch(safeIndex, sessionToken)
      return@runOnMain
    }

    sessionToken += 1
    activeLoadJob?.cancel()
    prefetchJob?.cancel()
    exoPlayer?.stop()
    exoPlayer?.clearMediaItems()
    emit(
      NativeWalkmanState(
        status = "idle",
        phase = "idle",
        index = safeIndex,
        total = nextWords.size,
        wordId = word.wordId,
        stepIndex = safeStep,
        spellLetterIndex = -1,
        sleepRemainingMs = currentSleepRemainingMs(),
        error = null
      )
    )
  }

  fun updateOptions(
    context: Context,
    nextAutoAdvance: Boolean,
    nextLoop: Boolean,
    nextBackgroundEnabled: Boolean
  ) = runOnMain {
    ensureInitialized(context)
    autoAdvance = nextAutoAdvance
    loop = nextLoop
    backgroundEnabled = nextBackgroundEnabled
  }

  fun setSleepTimer(context: Context, minutes: Int) = runOnMain {
    ensureInitialized(context)
    clearSleepTimerInternal()
    if (minutes <= 0) {
      emit(state.copy(sleepRemainingMs = null))
      return@runOnMain
    }
    val durationMs = minutes.toLong() * 60_000L
    sleepDeadlineElapsedMs = SystemClock.elapsedRealtime() + durationMs
    emit(state.copy(sleepRemainingMs = durationMs))

    val tick = object : Runnable {
      override fun run() {
        val rem = currentSleepRemainingMs()
        if (rem == null) return
        if (rem <= 0L) {
          triggerSleepExpiry()
          return
        }
        emit(state.copy(sleepRemainingMs = rem))
        mainHandler.postDelayed(this, 1000L)
      }
    }
    sleepRunnable = tick
    mainHandler.postDelayed(tick, 1000L)
  }

  private fun currentSleepRemainingMs(): Long? {
    val deadline = sleepDeadlineElapsedMs ?: return null
    return max(0L, deadline - SystemClock.elapsedRealtime())
  }

  private fun clearSleepTimerInternal() {
    sleepRunnable?.let { mainHandler.removeCallbacks(it) }
    sleepRunnable = null
    sleepDeadlineElapsedMs = null
  }

  private fun triggerSleepExpiry() {
    clearSleepTimerInternal()
    sessionToken += 1
    activeLoadJob?.cancel()
    prefetchJob?.cancel()
    exoPlayer?.stop()
    exoPlayer?.clearMediaItems()
    emit(
      state.copy(
        status = "finished",
        phase = "idle",
        stepIndex = 0,
        spellLetterIndex = -1,
        sleepRemainingMs = null
      )
    )
    boundService?.stopWalkmanForeground()
  }

  fun playCurrent() = runOnMain {
    val ctx = appContext ?: return@runOnMain
    ensureInitialized(ctx)
    if (words.isEmpty()) {
      emit(state.copy(status = "error", phase = "idle", error = "当前没有可播报的单词"))
      return@runOnMain
    }
    userManuallyPaused = false
    val deadline = sleepDeadlineElapsedMs
    if (deadline != null && SystemClock.elapsedRealtime() >= deadline) {
      triggerSleepExpiry()
      return@runOnMain
    }

    // 启动 MediaSessionService 托管前台通知与锁屏控制
    if (boundService == null) {
      val intent = Intent(ctx, ParroWalkmanMediaService::class.java)
      try {
        ctx.startService(intent)
      } catch (_: Throwable) {
        try {
          if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            ContextCompat.startForegroundService(ctx, intent)
          }
        } catch (_: Throwable) {
        }
      }
    }

    val safeIndex = state.index.coerceIn(0, words.lastIndex)
    val word = words[safeIndex]
    val resumeStep = if (state.wordId == word.wordId) {
      state.stepIndex.coerceIn(0, max(0, word.steps.lastIndex))
    } else {
      0
    }
    startWord(safeIndex, resumeStep, includeLeadGap = false)
  }

  fun pauseInternal(manual: Boolean) = runOnMain {
    if (manual) userManuallyPaused = true
    if (state.status != "playing" && state.status != "loading") return@runOnMain
    sessionToken += 1
    activeLoadJob?.cancel()
    exoPlayer?.pause()
    emit(state.copy(status = "paused", phase = "idle"))
  }

  fun stopPlayback() = runOnMain {
    userManuallyPaused = true
    clearSleepTimerInternal()
    sessionToken += 1
    activeLoadJob?.cancel()
    prefetchJob?.cancel()
    exoPlayer?.stop()
    exoPlayer?.clearMediaItems()
    val first = words.firstOrNull()
    emit(
      NativeWalkmanState(
        status = "idle",
        phase = "idle",
        index = 0,
        total = words.size,
        wordId = first?.wordId,
        stepIndex = 0,
        spellLetterIndex = -1,
        sleepRemainingMs = null,
        error = null
      )
    )
    boundService?.stopWalkmanForeground()
  }

  fun nextWord() = runOnMain {
    if (words.isEmpty()) return@runOnMain
    val nextIdx = if (state.index + 1 < words.size) {
      state.index + 1
    } else if (loop) {
      0
    } else {
      words.lastIndex
    }
    jumpToWord(nextIdx)
  }

  fun prevWord() = runOnMain {
    if (words.isEmpty()) return@runOnMain
    val prevIdx = if (state.index - 1 >= 0) {
      state.index - 1
    } else if (loop) {
      words.lastIndex
    } else {
      0
    }
    jumpToWord(prevIdx)
  }

  fun jumpToWord(index: Int) = runOnMain {
    if (words.isEmpty()) return@runOnMain
    val clamped = index.coerceIn(0, words.lastIndex)
    val wasPlaying = state.status == "playing" || state.status == "loading"
    sessionToken += 1
    activeLoadJob?.cancel()
    if (wasPlaying) {
      // 仅暂停而不 stop/clear，避免切词间隙触发 STATE_IDLE 导致后台前台服务被系统收回
      exoPlayer?.pause()
    } else {
      exoPlayer?.stop()
      exoPlayer?.clearMediaItems()
    }
    val target = words[clamped]
    emit(
      state.copy(
        status = if (wasPlaying) "playing" else if (state.status == "finished") "idle" else state.status,
        phase = "idle",
        index = clamped,
        wordId = target.wordId,
        stepIndex = 0,
        spellLetterIndex = -1,
        error = null
      )
    )
    if (wasPlaying) {
      startWord(clamped, 0, includeLeadGap = false)
    }
  }

  private fun startWord(wordIndex: Int, startStepIndex: Int, includeLeadGap: Boolean) {
    val synth = synthesizer ?: return
    val player = exoPlayer ?: return
    val word = words.getOrNull(wordIndex) ?: return

    sessionToken += 1
    val token = sessionToken
    activeLoadJob?.cancel()
    // 关键：跨词自动续播时绝不提前 stop()/clearMediaItems() 掉入 STATE_IDLE(NONE)，
    // 防止 Android 14/15/16 MediaSessionService 在熄屏后台释放前台通知后无法再次拉起 FGS！
    if (!includeLeadGap && player.isPlaying) {
      player.pause()
    }

    val safeStart = startStepIndex.coerceIn(0, max(0, word.steps.lastIndex))
    emit(
      state.copy(
        status = "playing",
        phase = phaseForStep(word.steps.getOrNull(safeStart)),
        index = wordIndex,
        total = words.size,
        wordId = word.wordId,
        stepIndex = safeStart,
        spellLetterIndex = word.steps.getOrNull(safeStart)?.letterIndex ?: -1,
        error = null
      )
    )

    activeLoadJob = ioScope.launch {
      try {
        val mediaItems = mutableListOf<MediaItem>()
        if (includeLeadGap) {
          val gapFile = synth.ensureSilenceWav(NEXT_WORD_GAP_MS)
          mediaItems.add(buildMediaItem(gapFile, word, safeStart, "pause", -1))
        }

        for (sIdx in safeStart until word.steps.size) {
          if (token != sessionToken) return@launch
          val step = word.steps[sIdx]
          val file = if (step.kind == "pause") {
            synth.ensureSilenceWav(step.durationMs)
          } else {
            synth.synthesizeStepToFile(step.text, step.language, step.rate)
          }
          val phase = phaseForStep(step)
          mediaItems.add(buildMediaItem(file, word, sIdx, phase, step.letterIndex))
        }

        if (token != sessionToken) return@launch

        withContext(Dispatchers.Main) {
          if (token != sessionToken) return@withContext
          if (mediaItems.isEmpty()) {
            handleWordPlaybackCompleted(token)
            return@withContext
          }
          player.setMediaItems(mediaItems, true)
          player.setPlaybackSpeed(1.0f) // 语速已在合成阶段应用，绝不重复加速
          player.prepare()
          player.playWhenReady = true
          schedulePrefetch(wordIndex, token)
        }
      } catch (err: Throwable) {
        withContext(Dispatchers.Main) {
          if (token != sessionToken) return@withContext
          emit(
            state.copy(
              status = "error",
              phase = "idle",
              error = err.message ?: "系统离线语音合成失败，请检查文字转语音设置"
            )
          )
        }
      }
    }
  }

  private fun handleWordPlaybackCompleted(token: Long) {
    if (token != sessionToken) return

    // 优先级 ①：定时关闭最高优先
    val deadline = sleepDeadlineElapsedMs
    if (deadline != null && SystemClock.elapsedRealtime() >= deadline) {
      triggerSleepExpiry()
      return
    }

    // 优先级 ②：自动播放下一词关 -> 停在当前词（即使 loop 为 true 也不续播）
    if (!autoAdvance) {
      exoPlayer?.stop()
      exoPlayer?.clearMediaItems()
      emit(
        state.copy(
          status = "paused",
          phase = "idle",
          stepIndex = 0,
          spellLetterIndex = -1
        )
      )
      return
    }

    // 优先级 ③：切往下一词（末词按 loop 决定回第一词或结束）
    var nextIdx = state.index + 1
    if (nextIdx >= words.size) {
      if (loop && words.isNotEmpty()) {
        nextIdx = 0
      } else {
        exoPlayer?.stop()
        exoPlayer?.clearMediaItems()
        emit(
          state.copy(
            status = "finished",
            phase = "idle",
            stepIndex = 0,
            spellLetterIndex = -1
          )
        )
        boundService?.stopWalkmanForeground()
        return
      }
    }

    startWord(nextIdx, 0, includeLeadGap = true)
  }

  /** 预合成后续最多 2 个单词，保证锁屏熄屏切词零卡顿且不一次性合成整本词书 */
  private fun schedulePrefetch(currentIndex: Int, token: Long) {
    val synth = synthesizer ?: return
    val snapshotWords = words
    prefetchJob?.cancel()
    prefetchJob = ioScope.launch {
      val targets = mutableListOf<NativeWalkmanWord>()
      for (offset in 1..2) {
        val idx = currentIndex + offset
        if (idx < snapshotWords.size) {
          targets.add(snapshotWords[idx])
        } else if (loop && snapshotWords.isNotEmpty()) {
          targets.add(snapshotWords[idx % snapshotWords.size])
        }
      }
      for (w in targets) {
        for (step in w.steps) {
          if (token != sessionToken) return@launch
          if (step.kind == "pause") continue
          try {
            synth.synthesizeStepToFile(step.text, step.language, step.rate)
          } catch (_: Throwable) {
            // 预取失败不影响当前词播放，切到该词时再报告具体错误
          }
        }
      }
    }
  }

  private fun phaseForStep(step: NativeWalkmanStep?): String {
    if (step == null) return "idle"
    return when (step.kind) {
      "en" -> "en"
      "spell_letter" -> "spell"
      "zh" -> "zh"
      "pause" -> when (step.reason) {
        "think_pause" -> "pause"
        "spell_intro", "spell_gap", "spell_word_gap" -> "spell"
        else -> "pause"
      }
      else -> "idle"
    }
  }

  private fun buildMediaItem(
    file: File,
    word: NativeWalkmanWord,
    stepIndex: Int,
    phase: String,
    letterIndex: Int
  ): MediaItem {
    val extras = Bundle().apply {
      putInt(EXTRA_STEP_INDEX, stepIndex)
      putString(EXTRA_PHASE, phase)
      putInt(EXTRA_LETTER_INDEX, letterIndex)
    }
    val metadata = MediaMetadata.Builder()
      .setTitle(word.spelling)
      .setDisplayTitle(word.spelling)
      .setArtist(word.zhText.ifBlank { "Parro 单词随身听" })
      .setAlbumTitle(queueTitle)
      .setExtras(extras)
      .build()
    return MediaItem.Builder()
      .setMediaId("${word.wordId}:$stepIndex")
      .setUri(Uri.fromFile(file))
      .setMediaMetadata(metadata)
      .build()
  }

  fun clearCache() {
    synthesizer?.clearCache()
  }

  fun releaseAll() = runOnMain {
    clearSleepTimerInternal()
    sessionToken += 1
    activeLoadJob?.cancel()
    prefetchJob?.cancel()
    ioScope.coroutineContext.cancelChildren()
    try {
      exoPlayer?.removeListener(playerListener)
      exoPlayer?.release()
    } catch (_: Throwable) {
    }
    exoPlayer = null
    forwardingPlayer = null
    synthesizer?.release()
    synthesizer = null
  }
}

/**
 * Android Media3 MediaSessionService：
 * 托管 ParroWalkmanRuntime 的词级 MediaSession，自动提供锁屏卡片、通知栏控键与蓝牙耳机按键控制。
 */
@OptIn(UnstableApi::class)
class ParroWalkmanMediaService : MediaSessionService() {

  private var mediaSession: MediaSession? = null

  override fun onCreate() {
    super.onCreate()
    val player = ParroWalkmanRuntime.attachService(this)
    val builder = MediaSession.Builder(this, player)
      .setId("parro_walkman_session")

    val launchIntent = packageManager.getLaunchIntentForPackage(packageName)
    if (launchIntent != null) {
      val pi = PendingIntent.getActivity(
        this,
        0,
        launchIntent,
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
      )
      builder.setSessionActivity(pi)
    }

    val session = builder.build()
    mediaSession = session
    // 立即向 MediaSessionService 注册会话，确保无需外部 MediaController 也能立刻激活通知栏与锁屏媒体控制
    addSession(session)
  }

  override fun onGetSession(controllerInfo: MediaSession.ControllerInfo): MediaSession? {
    return mediaSession
  }

  override fun onTaskRemoved(rootIntent: Intent?) {
    val player = mediaSession?.player
    if (player == null || !player.playWhenReady || !ParroWalkmanRuntime.isBackgroundEnabled()) {
      stopWalkmanForeground()
    }
  }

  fun stopWalkmanForeground() {
    try {
      stopForeground(STOP_FOREGROUND_REMOVE)
    } catch (_: Throwable) {
    }
    stopSelf()
  }

  override fun onDestroy() {
    ParroWalkmanRuntime.detachService(this)
    mediaSession?.release()
    mediaSession = null
    super.onDestroy()
  }
}
