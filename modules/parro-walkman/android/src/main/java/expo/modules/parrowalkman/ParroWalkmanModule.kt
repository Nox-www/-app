package expo.modules.parrowalkman

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class ParroWalkmanModule : Module() {

  private var stateListener: ((NativeWalkmanState) -> Unit)? = null

  override fun definition() = ModuleDefinition {
    Name("ParroWalkman")

    Events("onStateChange")

    OnStartObserving {
      val listener: (NativeWalkmanState) -> Unit = { snap ->
        sendEvent("onStateChange", snap.toMap())
      }
      stateListener = listener
      ParroWalkmanRuntime.addListener(listener)
    }

    OnStopObserving {
      stateListener?.let { ParroWalkmanRuntime.removeListener(it) }
      stateListener = null
    }

    Function("setQueue") { payload: Map<String, Any?> ->
      val ctx = appContext.reactContext ?: return@Function null
      val title = (payload["title"] as? String) ?: "单词听读"
      val initialIndex = (payload["initialIndex"] as? Number)?.toInt() ?: 0
      val initialStepIndex = (payload["initialStepIndex"] as? Number)?.toInt() ?: 0
      val preservePlaying = (payload["preservePlaying"] as? Boolean) ?: false
      val rawWords = (payload["words"] as? List<*>) ?: emptyList<Any?>()

      val parsedWords = rawWords.mapNotNull { item ->
        val m = item as? Map<*, *> ?: return@mapNotNull null
        val wordId = m["wordId"] as? String ?: return@mapNotNull null
        val spelling = (m["spelling"] as? String) ?: ""
        val zhText = (m["zhText"] as? String) ?: ""
        val rawSteps = (m["steps"] as? List<*>) ?: emptyList<Any?>()
        val steps = rawSteps.mapNotNull { s ->
          val sm = s as? Map<*, *> ?: return@mapNotNull null
          val kind = sm["kind"] as? String ?: return@mapNotNull null
          NativeWalkmanStep(
            kind = kind,
            text = (sm["text"] as? String) ?: "",
            language = (sm["language"] as? String) ?: "en-US",
            rate = (sm["rate"] as? Number)?.toFloat() ?: 1.0f,
            durationMs = (sm["durationMs"] as? Number)?.toInt() ?: 275,
            letterIndex = (sm["letterIndex"] as? Number)?.toInt() ?: -1,
            reason = (sm["reason"] as? String) ?: ""
          )
        }
        NativeWalkmanWord(
          wordId = wordId,
          spelling = spelling,
          zhText = zhText,
          steps = steps
        )
      }

      ParroWalkmanRuntime.setQueue(
        context = ctx,
        title = title,
        nextWords = parsedWords,
        initialIndex = initialIndex,
        initialStepIndex = initialStepIndex,
        preservePlaying = preservePlaying
      )
      null
    }

    Function("updateOptions") { opts: Map<String, Any?> ->
      val ctx = appContext.reactContext ?: return@Function null
      val autoAdvance = (opts["autoAdvance"] as? Boolean) ?: true
      val loop = (opts["loop"] as? Boolean) ?: true
      val backgroundEnabled = (opts["backgroundEnabled"] as? Boolean) ?: true
      ParroWalkmanRuntime.updateOptions(ctx, autoAdvance, loop, backgroundEnabled)
      null
    }

    Function("setSleepTimer") { minutes: Int ->
      val ctx = appContext.reactContext ?: return@Function null
      ParroWalkmanRuntime.setSleepTimer(ctx, minutes)
      null
    }

    Function("play") {
      val ctx = appContext.reactContext ?: return@Function null
      ParroWalkmanRuntime.ensureInitialized(ctx)
      ParroWalkmanRuntime.playCurrent()
      null
    }

    Function("pause") {
      ParroWalkmanRuntime.pauseInternal(manual = true)
      null
    }

    Function("stop") {
      ParroWalkmanRuntime.stopPlayback()
      null
    }

    Function("next") {
      ParroWalkmanRuntime.nextWord()
      null
    }

    Function("prev") {
      ParroWalkmanRuntime.prevWord()
      null
    }

    Function("jumpTo") { index: Int ->
      ParroWalkmanRuntime.jumpToWord(index)
      null
    }

    Function("getState") {
      ParroWalkmanRuntime.getState().toMap()
    }

    Function("clearCache") {
      ParroWalkmanRuntime.clearCache()
      null
    }
  }
}
