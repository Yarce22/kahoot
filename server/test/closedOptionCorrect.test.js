import { test } from 'node:test'
import assert from 'node:assert/strict'

process.env.JWT_SECRET ??= 'test-secret'
process.env.SUPABASE_URL ??= 'http://localhost:54321'
process.env.SUPABASE_SECRET_KEY ??= 'test-secret-key'
process.env.AUTH_MODE = 'jwt'

const { mockSupabaseSequence } = await import('./helpers/mockSupabase.js')
const { app } = await import('../src/index.js')
const { signToken } = await import('../src/lib/jwt.js')
const { default: request } = await import('supertest')

// A 'closed' question must always keep exactly one correct option.
const ADMIN = { id: 'admin-a', email: 'a@example.com', role: 'admin', is_active: true }
const token = () => signToken({ sub: ADMIN.id, email: ADMIN.email })

const ownerGateSteps = [
  { table: 'admins', result: { data: ADMIN, error: null } },
  { table: 'answer_options', result: { data: { question_id: 'question-1' }, error: null } },
  { table: 'questions', result: { data: { quiz_id: 'quiz-1' }, error: null } },
  { table: 'quizzes', result: { data: { owner_id: ADMIN.id }, error: null } }
]

test('PUT /api/options/:id — marking a closed option correct unmarks the others', async () => {
  const restore = mockSupabaseSequence([
    ...ownerGateSteps,
    { table: 'answer_options', result: { data: { id: 'opt-2', question: { type: 'closed' } }, error: null } },
    { table: 'answer_options', result: { data: { id: 'opt-2', question_id: 'question-1', text: 'B', is_correct: true }, error: null } },
    { table: 'answer_options', result: { data: null, error: null } }
  ])
  try {
    const res = await request(app)
      .put('/api/options/opt-2')
      .set('Authorization', `Bearer ${token()}`)
      .send({ text: 'B', is_correct: true })
    assert.equal(res.status, 200)
    assert.equal(res.body.is_correct, true)

    const updates = restore.calls.filter((c) => c.method === 'update')
    assert.deepEqual(updates.map((c) => c.args[0]), [{ text: 'B', is_correct: true }, { is_correct: false }])
    assert.ok(restore.calls.some((c) => c.method === 'neq' && c.args[0] === 'id' && c.args[1] === 'opt-2'))
    assert.ok(restore.calls.some((c) => c.method === 'eq' && c.args[0] === 'question_id' && c.args[1] === 'question-1'))
  } finally {
    restore()
  }
})

test('PUT /api/options/:id — unmarking the correct option of a closed question is refused with 422', async () => {
  const restore = mockSupabaseSequence([
    ...ownerGateSteps,
    { table: 'answer_options', result: { data: { id: 'opt-1', question: { type: 'closed' } }, error: null } }
  ])
  try {
    const res = await request(app)
      .put('/api/options/opt-1')
      .set('Authorization', `Bearer ${token()}`)
      .send({ text: 'A', is_correct: false })
    assert.equal(res.status, 422)
    assert.equal(res.body.error, 'closed questions must have exactly one correct option')
    assert.equal(restore.calls.some((c) => c.method === 'update'), false)
  } finally {
    restore()
  }
})

test('PUT /api/options/:id — a multiple question still toggles options independently', async () => {
  const restore = mockSupabaseSequence([
    ...ownerGateSteps,
    { table: 'answer_options', result: { data: { id: 'opt-1', question: { type: 'multiple' } }, error: null } },
    { table: 'answer_options', result: { data: { id: 'opt-1', question_id: 'question-1', text: 'A', is_correct: false }, error: null } }
  ])
  try {
    const res = await request(app)
      .put('/api/options/opt-1')
      .set('Authorization', `Bearer ${token()}`)
      .send({ text: 'A', is_correct: false })
    assert.equal(res.status, 200)
    assert.equal(restore.calls.filter((c) => c.method === 'update').length, 1)
  } finally {
    restore()
  }
})
