<template>
  <div class="user-attempt-view view-transition-enter">

    <!-- Attempt-start errors (409/404) — inline with a link back to the
         list, per the plan's design decision: the list's own fresh
         GET /quizzes already reflects the true state, so it's the correct
         place to re-decide what button to show, rather than guessing here. -->
    <template v-if="loadError">
      <p class="error-msg" role="alert">{{ loadError }}</p>
      <router-link to="/user/quizzes" class="btn btn-ghost">← Volver a mis exámenes</router-link>
    </template>

    <p v-else-if="!attempt" style="color: var(--text-secondary); font-family: 'Nunito', sans-serif; font-weight: 700;">
      Cargando…
    </p>

    <!-- Review screen — the only place the exam can be finished. -->
    <template v-else-if="reviewing">
      <div class="attempt-header">
        <span class="badge badge-purple">Revisión de respuestas</span>
        <span class="badge" :class="remainingSeconds <= 30 ? 'badge-orange' : 'badge-blue'">
          ⏱ {{ formattedRemaining }}
        </span>
      </div>

      <p v-if="answerError" class="error-msg" role="alert">{{ answerError }}</p>

      <div class="review-list">
        <div v-for="(q, idx) in questions" :key="q.id" class="card review-item">
          <div style="flex: 1;">
            <p class="review-question">{{ idx + 1 }}. {{ q.text }}</p>
            <p v-if="answerSummary(q)" class="review-answer">{{ answerSummary(q) }}</p>
            <span v-else class="badge badge-orange">Sin responder</span>
          </div>
          <button type="button" class="btn btn-ghost review-change" :disabled="frozen" @click="goTo(idx)">
            Cambiar respuesta
          </button>
        </div>
      </div>

      <button class="btn btn-coral" style="width: 100%; margin-top: 20px;" :disabled="submitting" @click="entregar()">
        {{ submitting ? 'Terminando…' : 'Terminar examen' }}
      </button>
    </template>

    <template v-else>
      <div class="attempt-header">
        <span class="badge badge-purple">Pregunta {{ currentIndex + 1 }} de {{ questions.length }}</span>
        <span class="badge" :class="remainingSeconds <= 30 ? 'badge-orange' : 'badge-blue'">
          ⏱ {{ formattedRemaining }}
        </span>
      </div>

      <p v-if="answerError" class="error-msg" role="alert">{{ answerError }}</p>

      <div v-if="currentQuestion" class="card" style="padding: 24px; margin-bottom: 20px;">
        <h2 class="nunito" style="font-weight: 800; font-size: 18px; color: var(--text-primary); margin-bottom: 16px;">
          {{ currentQuestion.text }}
        </h2>

        <!-- closed / true_false: single-select draft, sent on navigation. -->
        <div
          v-if="currentQuestion.type === 'closed' || currentQuestion.type === 'true_false'"
          class="option-list"
        >
          <button
            v-for="opt in currentQuestion.options"
            :key="opt.id"
            type="button"
            class="btn"
            :class="currentDraft.selectedOptionId === opt.id ? 'btn-primary' : 'btn-outline'"
            :disabled="frozen"
            @click="currentDraft.selectedOptionId = opt.id"
          >
            {{ opt.text }}
          </button>
        </div>

        <div v-else-if="currentQuestion.type === 'multiple'" class="option-list">
          <label v-for="opt in currentQuestion.options" :key="opt.id" class="checkbox-row">
            <input type="checkbox" :value="opt.id" v-model="currentDraft.selectedOptionIds" :disabled="frozen" />
            {{ opt.text }}
          </label>
        </div>

        <div v-else class="open-answer">
          <input
            v-model="currentDraft.answerText"
            class="input-sm"
            type="text"
            placeholder="Escribí tu respuesta…"
            maxlength="500"
            :disabled="frozen"
          />
        </div>
      </div>

      <!-- Every navigation saves the current answer first. -->
      <div class="attempt-nav">
        <button class="btn btn-ghost" :disabled="currentIndex === 0 || saving" @click="prev">
          ← Anterior
        </button>
        <button class="btn btn-primary" :disabled="saving" @click="next">
          {{ nextLabel }}
        </button>
      </div>
    </template>
  </div>
</template>

<script setup>
import { ref, computed, onMounted, onUnmounted } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useUserQuizzesStore } from '../../stores/userQuizzes.js'

const route = useRoute()
const router = useRouter()
const store = useUserQuizzesStore()

const attempt = ref(null)
const questions = ref([])
const currentIndex = ref(0)
const loadError = ref('')
const answerError = ref('')
const submitting = ref(false)
const saving = ref(false)
const reviewing = ref(false)
// Set when a question was opened from the review screen: its next button
// goes straight back to the review instead of to the following question.
const returnToReview = ref(false)

// frozen — set once an answer attempt comes back 409 ATTEMPT_EXPIRED/
// ATTEMPT_NOT_IN_PROGRESS: the server has stopped accepting answers, so
// navigation stops trying to save. Finishing stays enabled — submitting a
// frozen attempt is exactly what routes the usuario to their result.
const frozen = ref(false)

// drafts — questionId -> the answer being edited. saved — questionId -> the
// JSON of the last payload the server accepted, so unchanged answers are not
// re-sent on every navigation.
const drafts = ref({})
const saved = {}

const remainingSeconds = ref(0)
let timerHandle = null
// Guards the countdown's auto-submit so it can only ever fire once, even if
// the interval ticks again before navigation away completes.
let autoSubmitted = false

const currentQuestion = computed(() => questions.value[currentIndex.value])
const currentDraft = computed(() => drafts.value[currentQuestion.value?.id] ?? {})
const isLast = computed(() => currentIndex.value === questions.value.length - 1)
const nextLabel = computed(() => {
  if (returnToReview.value) return 'Guardar y volver a la revisión'
  return isLast.value ? 'Enviar' : 'Siguiente →'
})

function emptyDraft(q) {
  if (q.type === 'multiple') return { selectedOptionIds: [] }
  if (q.type === 'open') return { answerText: '' }
  return { selectedOptionId: null }
}

// payloadFor — the POST /answers body for a question, or null when nothing
// has been picked/typed yet.
function payloadFor(q) {
  const d = drafts.value[q.id]
  if (q.type === 'multiple') {
    return d.selectedOptionIds.length ? { questionId: q.id, selectedOptionIds: [...d.selectedOptionIds] } : null
  }
  if (q.type === 'open') {
    const text = d.answerText.trim()
    return text ? { questionId: q.id, answerText: text } : null
  }
  return d.selectedOptionId ? { questionId: q.id, selectedOptionId: d.selectedOptionId } : null
}

function answerSummary(q) {
  const p = payloadFor(q)
  if (!p) return null
  if (p.answerText) return p.answerText
  const ids = p.selectedOptionIds ?? [p.selectedOptionId]
  return q.options.filter((o) => ids.includes(o.id)).map((o) => o.text).join(', ')
}

// hydrate — rebuilds drafts from the answers a resumed attempt already has
// on the server, so the review screen survives a reload.
function hydrate(answers) {
  const byId = Object.fromEntries(questions.value.map((q) => [q.id, q]))
  for (const a of answers ?? []) {
    const q = byId[a.questionId]
    if (!q) continue
    if (q.type === 'open') drafts.value[q.id].answerText = a.answerText ?? ''
    else if (q.type === 'multiple') {
      // shortcut: the server stores a multiple answer as joined option texts, so an option whose text contains ', ' won't rehydrate; store ids if that ever matters.
      const texts = (a.answerText ?? '').split(', ')
      drafts.value[q.id].selectedOptionIds = q.options.filter((o) => texts.includes(o.text)).map((o) => o.id)
    } else drafts.value[q.id].selectedOptionId = a.selectedOptionId
    const p = payloadFor(q)
    if (p) saved[q.id] = JSON.stringify(p)
  }
}

function computeRemaining() {
  const ms = new Date(attempt.value.expiresAt).getTime() - Date.now()
  return Math.max(0, Math.floor(ms / 1000))
}

const formattedRemaining = computed(() => {
  const total = remainingSeconds.value
  const m = Math.floor(total / 60)
  const s = total % 60
  return `${m}:${String(s).padStart(2, '0')}`
})

onMounted(async () => {
  try {
    const res = await store.startAttempt(route.params.assignmentId)
    attempt.value = res.attempt
    // orderIndex is the server's authoritative question order — the payload
    // itself isn't guaranteed sorted, so this view sorts once rather than
    // trusting array order.
    questions.value = [...(res.questions ?? [])].sort((a, b) => a.orderIndex - b.orderIndex)
    drafts.value = Object.fromEntries(questions.value.map((q) => [q.id, emptyDraft(q)]))
    hydrate(res.answers)
    remainingSeconds.value = computeRemaining()
    timerHandle = setInterval(tick, 1000)
  } catch (e) {
    loadError.value = e.message === 'QUIZ_PAST_DUE' ? 'La fecha límite de este examen ya pasó.' : e.message
  }
})

onUnmounted(() => {
  if (timerHandle) clearInterval(timerHandle)
})

function tick() {
  remainingSeconds.value = computeRemaining()
  // Client-side countdown is UX only — the server independently enforces
  // the real deadline (answers 409 past expires_at). Best-effort auto-submit
  // at zero, guarded so it can only fire once.
  if (remainingSeconds.value <= 0 && !autoSubmitted) {
    autoSubmitted = true
    entregar(true)
  }
}

// saveCurrent — sends the current question's answer if it changed since the
// last accepted save. Returns false (and shows the error) when the save
// failed, so navigation stays on the question instead of losing the answer.
async function saveCurrent() {
  const q = currentQuestion.value
  if (frozen.value || !q) return true
  const payload = payloadFor(q)
  // A cleared answer that was saved before is re-sent empty so the server
  // doesn't keep the old one.
  const body = payload ?? (saved[q.id] ? { questionId: q.id, ...emptyDraft(q) } : null)
  if (!body || saved[q.id] === JSON.stringify(body)) return true

  answerError.value = ''
  saving.value = true
  try {
    await store.submitAnswer(attempt.value.id, body)
    saved[q.id] = JSON.stringify(body)
    return true
  } catch (e) {
    if (e.message === 'ATTEMPT_EXPIRED' || e.message === 'ATTEMPT_NOT_IN_PROGRESS') {
      frozen.value = true
      answerError.value = 'Se acabó el tiempo para responder. Podés terminar el examen para ver tu resultado.'
      reviewing.value = true
      return false
    }
    answerError.value = e.message
    return false
  } finally {
    saving.value = false
  }
}

async function next() {
  if (!(await saveCurrent())) return
  if (returnToReview.value || isLast.value) {
    returnToReview.value = false
    reviewing.value = true
  } else {
    currentIndex.value++
  }
}

async function prev() {
  if (!(await saveCurrent())) return
  returnToReview.value = false
  currentIndex.value--
}

function goTo(idx) {
  answerError.value = ''
  currentIndex.value = idx
  returnToReview.value = true
  reviewing.value = false
}

// entregar — POST /submit. `auto` distinguishes the countdown's best-effort
// call (no confirm — the usuario isn't there to answer a dialog) from the
// button's explicit, confirm()-gated call.
async function entregar(auto = false) {
  if (submitting.value) return
  const unanswered = questions.value.filter((q) => !payloadFor(q)).length
  const warning = unanswered ? ` Tenés ${unanswered} pregunta(s) sin responder.` : ''
  if (!auto && !confirm(`¿Terminar el examen?${warning} No vas a poder modificar tus respuestas después.`)) return

  submitting.value = true
  try {
    await store.submitAttempt(attempt.value.id)
    router.push(`/user/attempts/${attempt.value.id}/result`)
  } catch (e) {
    // ALREADY_SUBMITTED/EXPIRED mean the attempt is finalized one way or
    // another already — from the usuario's point of view the exam is over
    // either way, and GET /result will now succeed, so navigate there
    // instead of surfacing an error for something that already happened.
    if (e.message === 'ATTEMPT_ALREADY_SUBMITTED' || e.message === 'ATTEMPT_EXPIRED') {
      router.push(`/user/attempts/${attempt.value.id}/result`)
    } else {
      answerError.value = e.message
    }
  } finally {
    submitting.value = false
  }
}
</script>

<style scoped>
.user-attempt-view {
  min-height: 100vh;
  padding: 32px 24px 40px;
  max-width: 640px;
  margin: 0 auto;
  position: relative;
  z-index: 1;
}

.attempt-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 20px;
}

.option-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.checkbox-row {
  display: flex;
  align-items: center;
  gap: 10px;
  font-family: 'Nunito', sans-serif;
  font-weight: 600;
  font-size: 14px;
  color: var(--text-primary);
}

.open-answer {
  display: flex;
  flex-direction: column;
}

.attempt-nav {
  display: flex;
  justify-content: space-between;
  gap: 12px;
}

.review-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.review-item {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 14px 16px;
}

.review-question {
  font-family: 'Nunito', sans-serif;
  font-weight: 800;
  font-size: 14px;
  color: var(--text-primary);
  margin-bottom: 4px;
}

.review-answer {
  font-family: 'Nunito', sans-serif;
  font-weight: 600;
  font-size: 13px;
  color: var(--text-secondary);
}

.review-change {
  flex-shrink: 0;
  font-size: 12px;
  padding: 6px 10px;
}
</style>
