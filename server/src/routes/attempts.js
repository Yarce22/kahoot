import { Router } from 'express'
import supabase from '../lib/supabase.js'
import { requireJwtMode } from '../middleware/jwtGate.js'
import { requireAuth } from '../middleware/requireAuth.js'
import { requireStoreScope, resolveStoreFilter, applyStoreFilter } from '../middleware/requireStoreScope.js'
import { httpError } from '../lib/httpError.js'
import { isNoRowsReturned } from '../lib/pgErrors.js'

export const attemptsRouter = Router()

const DEFAULT_PAGE = 1
const DEFAULT_PAGE_SIZE = 25
const MAX_PAGE_SIZE = 100

// Mirrors quiz_attempts.status' CHECK constraint (migration 009). A value
// outside this set can only ever match zero rows, so it is a client error,
// not an empty result.
const ATTEMPT_STATUSES = ['in_progress', 'completed', 'expired']
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
// Accepts the two shapes the client actually sends: a bare calendar day
// (YYYY-MM-DD, what an <input type="date"> submits) and a full ISO datetime.
// The datetime shape MUST carry an explicit UTC marker (`Z` or ±HH:mm): JS
// parses an offset-less datetime as SERVER-LOCAL time while parsing the
// date-only form as UTC, so the same wall clock value normalized to a
// different instant depending on which shape was sent and on the TZ the
// process happens to run under. Rejecting it here is the only reading that
// does not silently depend on the deployment's timezone.
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2}))?$/
// A bare calendar day carries no time, so it needs widening on the `to` side —
// see the range loop below.
const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/
const INTEGER_RE = /^-?\d+$/

// This namespace has no legacy identity to fall back to — store scoping is
// meaningless without a JWT admin identity (design D3/D4).
attemptsRouter.use(requireJwtMode, requireAuth, requireStoreScope)

function parsePagination(query) {
  const page = Math.max(1, parseInt(query.page, 10) || DEFAULT_PAGE)
  const pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, parseInt(query.page_size, 10) || DEFAULT_PAGE_SIZE))
  return { page, pageSize }
}

function serializeAttemptRow(a) {
  return {
    id: a.id,
    quiz: a.quiz ?? null,
    user: a.user
      ? { id: a.user.id, fullName: a.user.full_name, email: a.user.email, puntoDeVenta: a.user.punto_de_venta }
      : null,
    cycle: a.cycle,
    status: a.status,
    totalQuestions: a.total_questions,
    correctCount: a.correct_count,
    scorePercent: a.score_percent,
    startedAt: a.started_at,
    submittedAt: a.submitted_at
  }
}

// GET /api/attempts — admin-facing history, store-scoped via the joined
// user's punto_de_venta (D8: deliberately NOT owner_id — a store manager
// must see their staff's results on any quiz, including ones they don't
// own). spec: Filter by User and Punto de Venta.
attemptsRouter.get('/', async (req, res, next) => {
  let effectiveStore
  try {
    // `|| undefined`: `?punto_de_venta=` (what an "All stores" <select> option
    // with value="" submits) is not nullish, so passing it through would read
    // as an EXPLICIT filter for the store literally named '' — zero rows for a
    // superadmin who asked for everything, and a spurious 403 for anyone else.
    effectiveStore = resolveStoreFilter(req, req.query.punto_de_venta || undefined)
  } catch (err) {
    return next(err)
  }

  // Filters are validated BEFORE they reach the query builder. Previously
  // every one of them was forwarded verbatim: `cycle=abc` became Number('abc')
  // = NaN inside .eq(), and quiz_id/user_id/status were never checked against
  // the UUID columns and CHECK enum they filter — so a malformed value
  // surfaced as a Postgres error (500) instead of a 400.
  if (req.query.quiz_id !== undefined && !UUID_RE.test(req.query.quiz_id)) {
    return next(httpError(400, 'quiz_id must be a UUID'))
  }
  if (req.query.user_id !== undefined && !UUID_RE.test(req.query.user_id)) {
    return next(httpError(400, 'user_id must be a UUID'))
  }
  if (req.query.status !== undefined && !ATTEMPT_STATUSES.includes(req.query.status)) {
    return next(httpError(400, `status must be one of: ${ATTEMPT_STATUSES.join(', ')}`))
  }

  let cycle
  if (req.query.cycle !== undefined) {
    // Number() is far too forgiving to be the gate on its own: it reads '' AND
    // any whitespace-only string as 0, so `?cycle=%20` silently became a filter
    // for cycle 0, and it also accepts '0x10'/'1e3', which are not integer
    // literals. Match the literal shape FIRST, then convert.
    if (typeof req.query.cycle !== 'string' || !INTEGER_RE.test(req.query.cycle)) {
      return next(httpError(400, 'cycle must be an integer'))
    }
    cycle = Number(req.query.cycle)
  }

  // from/to bound started_at (route contract). Date.parse alone is NOT a
  // stand-in for what timestamptz accepts — it happily reads '5' and '0' as
  // years, so those passed the gate and then failed inside Postgres as a 500,
  // the exact outcome this check exists to prevent. The shape is pinned to
  // ISO 8601 first (date-only or full datetime, which is what the client
  // sends), then Date.parse rejects the shapes that are well-formed but not
  // real dates (2026-13-45). The NORMALIZED value is what reaches the query:
  // forwarding the raw string handed Postgres whatever the caller typed.
  const range = {}
  for (const key of ['from', 'to']) {
    const value = req.query[key]
    if (value === undefined) continue
    if (typeof value !== 'string' || !ISO_DATE_RE.test(value) || Number.isNaN(Date.parse(value))) {
      return next(httpError(400, `${key} must be an ISO 8601 date`))
    }
    // A date-only `to` names a calendar DAY, and `to` is applied with .lte(),
    // so it has to land on the LAST instant of that day. Normalizing it to
    // midnight (as `from` correctly is, that being the inclusive edge of a
    // .gte() bound) excluded every attempt started on the final day — the one
    // the caller explicitly asked to include. Only a BARE day is widened: a
    // value that already carries a time is an exact instant, not a day.
    range[key] = key === 'to' && DATE_ONLY_RE.test(value)
      ? new Date(`${value}T23:59:59.999Z`).toISOString()
      : new Date(value).toISOString()
  }

  const { page, pageSize } = parsePagination(req.query)
  const start = (page - 1) * pageSize

  // Paged server-side with `.range()` + `{ count: 'exact' }`: the previous
  // "fetch everything, then slice in JS" approach silently inherited
  // PostgREST's max-rows cap, so `total` reported the size of the truncated
  // response rather than the real match count, and every page past the cap was
  // unreachable no matter what `page` the caller asked for.
  let query = supabase
    .from('quiz_attempts')
    .select('id, quiz_id, cycle, status, total_questions, correct_count, score_percent, started_at, submitted_at, quiz:quizzes(id, title), user:users!inner(id, full_name, email, punto_de_venta)', { count: 'exact' })
    .order('started_at', { ascending: false })

  if (req.query.quiz_id) query = query.eq('quiz_id', req.query.quiz_id)
  if (req.query.user_id) query = query.eq('user_id', req.query.user_id)
  if (req.query.status) query = query.eq('status', req.query.status)
  if (cycle !== undefined) query = query.eq('cycle', cycle)
  if (range.from) query = query.gte('started_at', range.from)
  if (range.to) query = query.lte('started_at', range.to)
  query = applyStoreFilter(query, effectiveStore, 'user.punto_de_venta')

  // `.range` is inclusive on both ends, hence the -1.
  query = query.range(start, start + pageSize - 1)

  const { data, error, count } = await query
  if (error) return next(error)

  // Defense in depth behind the `!inner` embed above. `!inner` is what makes
  // the store filter EXCLUDE non-matching rows rather than return them with a
  // nulled user, so a row arriving here without a user means that embed is not
  // doing its job. Such a row's store cannot be verified, so it is dropped
  // rather than serialized as `user: null` — fail closed, not open.
  const verifiableRows = (data ?? []).filter((a) => a.user)

  res.json({
    attempts: verifiableRows.map(serializeAttemptRow),
    page,
    page_size: pageSize,
    total: count ?? 0
  })
})

// GET /api/attempts/:id — admins MAY see correct answers (same contract as
// GET /api/sessions/:pin/results). 404 (not 403) when the attempt exists
// but is outside the caller's store — a 403 would confirm the row exists
// to another store's admin (D9).
attemptsRouter.get('/:id', async (req, res, next) => {
  const { id } = req.params

  // quiz_attempts.id is a uuid column, so a malformed `:id` reaches Postgres as
  // an UNCASTABLE literal (22P02) — NOT as PostgREST's no-rows signal — and the
  // not-found branch below, gated on PGRST116 alone, therefore fell through to
  // the generic error branch and answered 500. A missing or malformed id in the
  // URL (an unset client-side ref serialized as the literal string 'undefined',
  // say) is a routine client mistake, not a database failure, so it answers the
  // SAME 404 a well-formed unknown id does — same message, so a caller cannot
  // tell "malformed" apart from "not found", exactly as the store check below
  // refuses to distinguish "another store" from "does not exist" (D9).
  if (!UUID_RE.test(id)) return next(httpError(404, 'Attempt not found'))

  const { data: attempt, error } = await supabase
    .from('quiz_attempts')
    .select('id, quiz_id, cycle, status, total_questions, correct_count, score_percent, started_at, submitted_at, quiz:quizzes(id, title), user:users(id, full_name, email, punto_de_venta)')
    .eq('id', id)
    .single()

  // `error || !attempt` could not tell "no such attempt" apart from "the
  // database itself failed", so a connection drop or a permission error came
  // back as a confident 404 — an outage disguised as a routine answer. Only
  // PostgREST's no-rows signal means not found; anything else propagates.
  if (isNoRowsReturned(error) || (!error && !attempt)) return next(httpError(404, 'Attempt not found'))
  if (error) return next(error)

  if (req.admin.role !== 'superadmin' && attempt.user?.punto_de_venta !== req.admin.punto_de_venta) {
    return next(httpError(404, 'Attempt not found'))
  }

  const { data: answers, error: answersError } = await supabase
    .from('quiz_attempt_answers')
    .select('question_id, answer_text, selected_option_id, is_correct')
    .eq('attempt_id', id)

  if (answersError) return next(answersError)

  // Every question of the quiz is listed, answered or not, so an admin can
  // re-grade any of them (older attempts have no row for unanswered ones).
  const { data: questions, error: questionsError } = await supabase
    .from('questions')
    .select('id, text, type, order_index')
    .eq('quiz_id', attempt.quiz_id)
    .order('order_index', { ascending: true })

  if (questionsError) return next(questionsError)

  const answerByQuestion = Object.fromEntries((answers ?? []).map((a) => [a.question_id, a]))
  const questionIds = (questions ?? []).map((q) => q.id)
  let correctTextsByQuestion = {}
  const optionTextById = {}

  if (questionIds.length > 0) {
    const { data: options, error: optionsError } = await supabase
      .from('answer_options')
      .select('id, question_id, text, is_correct')
      .in('question_id', questionIds)

    if (optionsError) return next(optionsError)

    for (const opt of options ?? []) {
      optionTextById[opt.id] = opt.text
      if (!opt.is_correct) continue
      if (!correctTextsByQuestion[opt.question_id]) correctTextsByQuestion[opt.question_id] = []
      correctTextsByQuestion[opt.question_id].push(opt.text)
    }
  }

  res.json({
    ...serializeAttemptRow(attempt),
    answers: (questions ?? []).map((q) => {
      const a = answerByQuestion[q.id]
      return {
        questionId: q.id,
        questionText: q.text,
        questionType: q.type,
        // Single-choice answers store selected_option_id, not answer_text.
        answerText: a?.answer_text ?? optionTextById[a?.selected_option_id] ?? null,
        isCorrect: a ? a.is_correct : null,
        correctAnswer: (correctTextsByQuestion[q.id] ?? []).join(', ') || null
      }
    })
  })
})

// PATCH /api/attempts/:id/answers/:questionId — an admin overrides the verdict
// of one question of a finalized attempt, and the attempt's score is
// recomputed from the stored verdicts. Same store scoping and 404 contract as
// GET /:id.
attemptsRouter.patch('/:id/answers/:questionId', async (req, res, next) => {
  const { id, questionId } = req.params
  const { isCorrect } = req.body ?? {}

  if (!UUID_RE.test(id)) return next(httpError(404, 'Attempt not found'))
  if (!UUID_RE.test(questionId)) return next(httpError(404, 'Question not found'))
  if (typeof isCorrect !== 'boolean') return next(httpError(400, 'isCorrect must be a boolean'))

  const { data: attempt, error } = await supabase
    .from('quiz_attempts')
    .select('id, quiz_id, status, total_questions, user:users(punto_de_venta)')
    .eq('id', id)
    .single()

  if (isNoRowsReturned(error) || (!error && !attempt)) return next(httpError(404, 'Attempt not found'))
  if (error) return next(error)

  if (req.admin.role !== 'superadmin' && attempt.user?.punto_de_venta !== req.admin.punto_de_venta) {
    return next(httpError(404, 'Attempt not found'))
  }

  // An in-progress attempt is still being answered and has no score yet.
  if (attempt.status === 'in_progress') return next(httpError(409, 'ATTEMPT_IN_PROGRESS'))

  const { data: question, error: questionError } = await supabase
    .from('questions')
    .select('id')
    .eq('id', questionId)
    .eq('quiz_id', attempt.quiz_id)
    .single()

  if (isNoRowsReturned(questionError) || (!questionError && !question)) return next(httpError(404, 'Question not found'))
  if (questionError) return next(questionError)

  // Upsert, not update: older attempts have no row for unanswered questions.
  const { error: upsertError } = await supabase
    .from('quiz_attempt_answers')
    .upsert({ attempt_id: id, question_id: questionId, is_correct: isCorrect }, { onConflict: 'attempt_id,question_id' })

  if (upsertError) return next(upsertError)

  const { data: verdicts, error: verdictsError } = await supabase
    .from('quiz_attempt_answers')
    .select('is_correct')
    .eq('attempt_id', id)

  if (verdictsError) return next(verdictsError)

  const totalQuestions = attempt.total_questions ?? 0
  const correctCount = (verdicts ?? []).filter((v) => v.is_correct).length
  const scorePercent = totalQuestions === 0 ? 0 : Math.round((correctCount / totalQuestions) * 100)

  const { error: updateError } = await supabase
    .from('quiz_attempts')
    .update({ correct_count: correctCount, score_percent: scorePercent })
    .eq('id', id)

  if (updateError) return next(updateError)

  res.json({ questionId, isCorrect, correctCount, totalQuestions, scorePercent })
})
