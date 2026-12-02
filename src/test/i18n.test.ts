import { describe, it, expect } from 'vitest'
import en from '../i18n/locales/en.json'
import zh from '../i18n/locales/zh.json'
import ja from '../i18n/locales/ja.json'
import ko from '../i18n/locales/ko.json'
import tr from '../i18n/locales/tr.json'

function flatKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  return Object.entries(obj).flatMap(([k, v]) => {
    const key = prefix ? `${prefix}.${k}` : k
    return typeof v === 'object' && v !== null
      ? flatKeys(v as Record<string, unknown>, key)
      : [key]
  })
}

const enKeys = flatKeys(en)

describe('i18n locale completeness', () => {
  it('zh has all keys from en', () => {
    const zhKeys = flatKeys(zh)
    const missing = enKeys.filter((k) => !zhKeys.includes(k))
    expect(missing).toEqual([])
  })

  it('ja has all keys from en', () => {
    const jaKeys = flatKeys(ja)
    const missing = enKeys.filter((k) => !jaKeys.includes(k))
    expect(missing).toEqual([])
  })

  it('ko has all keys from en', () => {
    const koKeys = flatKeys(ko)
    const missing = enKeys.filter((k) => !koKeys.includes(k))
    expect(missing).toEqual([])
  })

  it('en has expected top-level namespaces', () => {
    expect(Object.keys(en)).toEqual(expect.arrayContaining(['notch', 'settings', 'tray', 'trial']))
  })

  it('ja tray.quit is translated', () => {
    expect(ja.tray.quit).not.toBe(en.tray.quit)
  })

  it('ko tray.quit is translated', () => {
    expect(ko.tray.quit).not.toBe(en.tray.quit)
  })

  it('all five locales cover layered Agent Skill scope copy', () => {
    const keys = [
      'skillSource',
      'skillStatus',
      'agentSkills',
      'managedSkills',
      'unmanagedSkills',
      'inheritedManagedNoResults',
      'inheritedUnmanagedNoResults',
      'sharedAdoptAction',
      'sharedAdoptBusy',
      'sharedViewDetails',
      'builtinSkills',
    ]
    const locales = [en, zh, ja, ko, tr].map(
      (locale) => locale.skills.agentManagement as Record<string, unknown>,
    )

    for (const locale of locales) {
      for (const key of keys) {
        expect(locale[key], key).toEqual(expect.any(String))
        expect(String(locale[key]).trim(), key).not.toBe('')
      }
    }

    expect(locales.map((locale) => locale.builtinSkills)).toEqual([
      'Built-in read-only',
      '内置只读',
      '組み込み読み取り専用',
      '기본 제공 읽기 전용',
      'Yerleşik salt okunur',
    ])

    const sharedDeleteKeys = [
      'managedTitle',
      'unmanagedTitle',
      'confirm',
      'busy',
      'managedDescription',
      'managedPreserved',
      'unmanagedDescription',
      'unmanagedPermanent',
    ]
    for (const locale of locales) {
      const sharedDelete = locale.sharedDelete as Record<string, unknown>
      for (const key of sharedDeleteKeys) {
        expect(sharedDelete[key], key).toEqual(expect.any(String))
        expect(String(sharedDelete[key]).trim(), key).not.toBe('')
      }
    }

    const actionKeys = [
      'delete',
      'deleting',
      'deleteNamed',
      'deletingNamed',
      'adopt',
      'preparingAdopt',
      'adopting',
      'batchSelect',
      'selected',
      'selectCurrent',
      'selectCurrentAdoptable',
      'clear',
      'batchDelete',
      'adoptToCenter',
      'cancelSelection',
      'batchManage',
      'selectNamed',
    ]
    for (const locale of locales) {
      const actions = locale.actions as Record<string, unknown>
      for (const key of actionKeys) {
        expect(actions[key], key).toEqual(expect.any(String))
        expect(String(actions[key]).trim(), key).not.toBe('')
      }
    }
  })
})

const STATIC_KEY = /^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)*$/
const PLURAL_SUFFIXES = ['_zero', '_one', '_two', '_few', '_many', '_other']

const rawSources = import.meta.glob('../**/*.{ts,tsx}', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>

const isProductionSource = (path: string) =>
  !/(^|\/)test\//.test(path) && !/\.test\.tsx?$/.test(path)

function collectReferencedKeys(): string[] {
  const keys = new Set<string>()
  for (const [path, source] of Object.entries(rawSources)) {
    if (!isProductionSource(path)) continue
    const call = /\bt\(\s*(['"])((?:(?!\1)[^\\\n])+)\1/g
    for (const match of source.matchAll(call)) {
      const key = match[2]
      if (STATIC_KEY.test(key)) keys.add(key)
    }
  }
  return [...keys].sort()
}

function localeEntries(obj: Record<string, unknown>, prefix = ''): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k
    if (typeof v === 'object' && v !== null) {
      Object.assign(out, localeEntries(v as Record<string, unknown>, key))
    } else {
      out[key] = v
    }
  }
  return out
}

describe('every translation key used in code exists in all five locales', () => {
  const referencedKeys = collectReferencedKeys()
  const locales: Record<string, Record<string, unknown>> = {
    en: localeEntries(en as Record<string, unknown>),
    zh: localeEntries(zh as Record<string, unknown>),
    ja: localeEntries(ja as Record<string, unknown>),
    ko: localeEntries(ko as Record<string, unknown>),
    tr: localeEntries(tr as Record<string, unknown>),
  }

  const resolveKey = (entries: Record<string, unknown>, key: string): unknown => {
    if (key in entries) return entries[key]
    for (const suffix of PLURAL_SUFFIXES) {
      if (`${key}${suffix}` in entries) return entries[`${key}${suffix}`]
    }
    return undefined
  }

  it('collects the keys the app asks for', () => {
    expect(referencedKeys.length).toBeGreaterThan(500)
  })

  for (const [name, entries] of Object.entries(locales)) {
    it(`${name} defines every referenced key`, () => {
      const missing = referencedKeys.filter((key) => resolveKey(entries, key) === undefined)
      expect(missing).toEqual([])
    })

    it(`${name} has a non-empty string for every referenced key`, () => {
      const blank = referencedKeys.filter((key) => {
        const value = resolveKey(entries, key)
        return typeof value !== 'string' || value.length === 0
      })
      expect(blank).toEqual([])
    })
  }
})
