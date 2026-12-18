import { expect, test } from 'bun:test'
import { createI18n } from '@openagentinbox/i18n'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderToStaticMarkup } from 'react-dom/server'
import { I18nextProvider } from 'react-i18next'
import { ToastProvider } from '@/components/ui/toast'
import { DecisionFields, DecisionModelSettings, matchesStoredKey, selectProtocol } from './decision-model-settings'

test('protocol selection updates untouched model, URL placeholder and discovery hint', () => {
  const i18n = createI18n('en')
  const render = (value: ReturnType<typeof selectProtocol>, needsKey = false) => renderToStaticMarkup(
    <I18nextProvider i18n={i18n}>
      <DecisionFields value={value} catalog={{ models: needsKey ? [] : ['custom-id'], needsKey }}
        change={() => {}} refresh={() => {}} discovering={false} stored={false} />
    </I18nextProvider>,
  )
  const initial = selectProtocol('systemone')
  expect(render(initial)).toContain('value="jev-latest"')
  expect(render(initial)).toContain('placeholder="https://api.typesafe.ai"')
  const openai = selectProtocol('openai', { ...initial, apiKey: 'secret' })
  expect(openai.apiKey).toBe('')
  expect(render(openai)).toContain('value="gpt-6-luna"')
  expect(render(openai)).toContain('placeholder="https://api.openai.com/v1"')
  const gemini = selectProtocol('gemini', openai)
  expect(render(gemini)).toContain('value="gemini-decision-2"')
  expect(render(gemini)).toContain('placeholder="https://generativelanguage.googleapis.com/v1beta"')
  expect(render(gemini, true)).toContain(i18n.t('settings.decisionNeedsKey'))
  expect(render(gemini)).not.toContain(i18n.t('settings.decisionNeedsKey'))
  expect(render(gemini)).toContain('<option value="custom-id"')
  expect(selectProtocol('openai', { ...gemini, model: 'manual', touched: true }).model).toBe('manual')
})

test('decision card presents the three protocols in order with the first selected', () => {
  const i18n = createI18n('en')
  const client = new QueryClient()
  const html = renderToStaticMarkup(<I18nextProvider i18n={i18n}><QueryClientProvider client={client}>
    <ToastProvider><DecisionModelSettings /></ToastProvider>
  </QueryClientProvider></I18nextProvider>)
  expect(html).toContain(i18n.t('settings.decisionTitle'))
  expect(html).toMatch(/aria-pressed="true"[^>]*>SystemOne<.*>OpenAI<.*>Gemini</)
  expect(html).toContain('type="password"')
  expect(html).toContain('value="jev-latest"')
  client.clear()
})

test('saved keys match the same normalized custom URL and protocol only', () => {
  const config = {
    id: 'saved', kind: 'decision' as const, driver: 'openai', model: 'custom', endpoint: 'https://model.example',
    dimensions: null, enabled: true, hasApiKey: true, createdAt: '', updatedAt: '',
  }
  const value = selectProtocol('openai', undefined, config)
  expect(matchesStoredKey(value, config)).toBe(true)
  expect(matchesStoredKey({ ...value, baseUrl: 'https://model.example/' }, config)).toBe(true)
  expect(matchesStoredKey({ ...value, baseUrl: '' }, config)).toBe(false)
  expect(matchesStoredKey({ ...value, driver: 'gemini' }, config)).toBe(false)
  expect(matchesStoredKey({ ...value, baseUrl: '' }, { ...config, endpoint: null })).toBe(true)
})
