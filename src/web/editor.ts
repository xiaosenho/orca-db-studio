// CodeMirror 6 SQL editor, bundled locally into dist/web/app.js (no CDN).
import { Compartment, EditorState, Prec } from '@codemirror/state'
import {
  EditorView,
  keymap,
  lineNumbers,
  highlightActiveLine,
  highlightActiveLineGutter,
  drawSelection,
  dropCursor
} from '@codemirror/view'
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import { sql, PostgreSQL, MySQL, SQLite } from '@codemirror/lang-sql'
import { syntaxHighlighting, HighlightStyle, bracketMatching, indentOnInput } from '@codemirror/language'
import { autocompletion, completionKeymap, closeBrackets, closeBracketsKeymap } from '@codemirror/autocomplete'
import { tags } from '@lezer/highlight'
import type { Engine } from '../protocol'

export type OrcaTypography = {
  fontFamily: string
  cssFontFamily: string
  fontSize: number
  fontWeight: string
  lineHeight: number
  fontLigatures: boolean
  wordWrap: 'on' | 'off'
  minimap: boolean
}

const FALLBACK_SANS = '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif'
const FALLBACK_MONO = 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace'

let lastTypography: Partial<OrcaTypography> | null = null
let typographyWatched = false

function setVar(root: HTMLElement, name: string, value: string): void {
  if (root.style.getPropertyValue(name) !== value) root.style.setProperty(name, value)
}

/**
 * Mirrors Orca's theme font stacks and editor typography (zoom included) into CSS variables.
 * Preserves the last fetched OrcaTypography when called without arguments (e.g. on light/dark toggle)
 * so `--db-font-mono` is never ping-ponged back and forth.
 */
export function applyOrcaTypography(typography?: Partial<OrcaTypography> | null): void {
  if (typography) lastTypography = typography
  const effective = typography ?? lastTypography
  const root = document.documentElement
  const computed = getComputedStyle(root)
  const sans = computed.getPropertyValue('--orca-font-sans').trim()
  const mono = computed.getPropertyValue('--orca-font-mono').trim()
  const family = effective?.cssFontFamily?.trim() || effective?.fontFamily?.trim()
  setVar(root, '--db-font-sans', sans || FALLBACK_SANS)
  setVar(root, '--db-font-mono', family || mono || FALLBACK_MONO)
  if (!effective) return

  const size = Number(effective.fontSize)
  if (Number.isFinite(size) && size >= 8 && size <= 32) {
    const px = `${size}px`
    setVar(root, '--db-font-size', px)
    setVar(root, '--db-editor-font-size', px)
  }
  if (family) setVar(root, '--db-editor-font-family', family)
  if (effective.fontWeight) setVar(root, '--db-editor-font-weight', effective.fontWeight)
  const lineHeight = Number(effective.lineHeight)
  if (Number.isFinite(lineHeight) && lineHeight > 0) {
    setVar(root, '--db-editor-line-height', lineHeight > 5 ? `${lineHeight}px` : String(lineHeight))
  }
  if (typeof effective.fontLigatures === 'boolean') {
    setVar(root, '--db-editor-font-ligatures', effective.fontLigatures ? 'normal' : 'none')
  }
}

export async function syncOrcaTypography(): Promise<void> {
  if (typeof orca !== 'undefined' && orca.host?.has?.('editor.readTypography')) {
    try {
      const info = await orca.host.call('editor.readTypography', undefined)
      applyOrcaTypography(info)
      return
    } catch { /* fall back to the injected --orca-* CSS variables */ }
  }
  applyOrcaTypography()
}

/**
 * Keeps the UI and SQL editor in sync with Orca's font and theme changes.
 * Never observes `html.style` mutations to trigger IPC, eliminating any chance of a rate-limit loop.
 */
export function watchOrcaTypography(onChange?: () => void): void {
  if (typographyWatched) return
  typographyWatched = true
  void syncOrcaTypography().then(() => onChange?.())
  if (typeof orca !== 'undefined' && typeof orca.on === 'function') {
    try {
      orca.on('editor.typography.changed', (info) => {
        applyOrcaTypography(info)
        onChange?.()
      })
    } catch { /* older hosts only emit theme */ }
  }
  const html = document.documentElement
  let lastClass = html.className
  new MutationObserver(() => {
    const nextClass = html.className
    if (nextClass === lastClass) return
    lastClass = nextClass
    applyOrcaTypography()
    onChange?.()
  }).observe(html, { attributes: true, attributeFilter: ['class'] })
}

const dark = typeof document !== 'undefined' && document.documentElement.classList.contains('dark')

const theme = EditorView.theme({
  '&': {
    height: '100%',
    color: 'var(--orca-foreground)',
    backgroundColor: 'var(--orca-background)',
    fontFamily: 'var(--db-font-mono)',
    fontSize: 'var(--db-editor-font-size, var(--db-font-size))',
    fontWeight: 'var(--db-editor-font-weight, normal)',
    fontVariantLigatures: 'var(--db-editor-font-ligatures, normal)'
  },
  '.cm-scroller': { fontFamily: 'inherit', lineHeight: 'var(--db-editor-line-height, 1.55)', overflow: 'auto' },
  '.cm-content': { padding: '8px 0', caretColor: 'var(--orca-primary)' },
  '.cm-gutters': {
    backgroundColor: 'var(--orca-muted)',
    color: 'var(--orca-muted-foreground)',
    border: 'none',
    borderRight: '1px solid var(--orca-border)',
    minWidth: '34px'
  },
  '.cm-lineNumbers .cm-gutterElement': { padding: '0 8px 0 4px' },
  '.cm-activeLine': { backgroundColor: 'var(--orca-accent)' },
  '.cm-activeLineGutter': { backgroundColor: 'var(--orca-accent)', color: 'var(--orca-foreground)' },
  '.cm-selectionBackground, &.cm-focused .cm-selectionBackground': { backgroundColor: 'var(--orca-accent)' },
  '.cm-cursor': { borderLeftColor: 'var(--orca-primary)' },
  '.cm-matchingBracket': { backgroundColor: 'var(--orca-accent)', outline: '1px solid var(--orca-border)' },
  '.cm-tooltip': {
    backgroundColor: 'var(--orca-popover)',
    color: 'var(--orca-popover-foreground)',
    border: '1px solid var(--orca-border)',
    borderRadius: 'var(--orca-radius)'
  },
  '.cm-tooltip-autocomplete ul li[aria-selected]': {
    backgroundColor: 'var(--orca-primary)',
    color: 'var(--orca-primary-foreground)'
  }
}, { dark })

const highlight = HighlightStyle.define([
  { tag: tags.keyword, color: 'var(--db-keyword)', fontWeight: '600' },
  { tag: [tags.string, tags.special(tags.string)], color: 'var(--db-string)' },
  { tag: [tags.number, tags.bool, tags.null], color: 'var(--db-number)' },
  { tag: tags.comment, color: 'var(--db-comment)', fontStyle: 'italic' },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName)], color: 'var(--db-function)' },
  { tag: [tags.operator, tags.punctuation], color: 'var(--orca-muted-foreground)' },
  { tag: tags.typeName, color: 'var(--db-type)' },
  { tag: tags.variableName, color: 'var(--orca-foreground)' }
])

function dialect(engine: Engine, ccloudResourceType?: string) {
  if (engine === 'ccloud') {
    return (ccloudResourceType ?? '').toLowerCase() === 'postgresql' ? PostgreSQL : MySQL
  }
  if (engine === 'mysql') return MySQL
  if (engine === 'postgres') return PostgreSQL
  return SQLite
}

export type EditorHandle = {
  view: EditorView
  getSql(): string
  setSql(value: string): void
  getSelection(): { from: number; to: number }
  setContext(engine: Engine, schema: Record<string, string[]>, ccloudResourceType?: string): void
  focus(): void
  destroy(): void
}

/** Creates a syntax-highlighted SQL editor. `onRun` fires on Cmd/Ctrl+Enter. */
export function createEditor(
  parent: HTMLElement,
  initialSql: string,
  engine: Engine,
  onChange: (sql: string) => void,
  onRun: () => void,
  initialSchema: Record<string, string[]> = {},
  ccloudResourceType?: string
): EditorHandle {
  const language = new Compartment()
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc: initialSql,
      extensions: [
        lineNumbers(),
        highlightActiveLineGutter(),
        highlightActiveLine(),
        drawSelection(),
        dropCursor(),
        history(),
        bracketMatching(),
        closeBrackets(),
        indentOnInput(),
        autocompletion(),
        syntaxHighlighting(highlight),
        language.of(sql({ dialect: dialect(engine, ccloudResourceType), upperCaseKeywords: true, schema: initialSchema })),
        EditorView.lineWrapping,
        theme,
        Prec.highest(keymap.of([
          { key: 'Mod-Enter', run: () => { onRun(); return true } },
          indentWithTab
        ])),
        keymap.of([...closeBracketsKeymap, ...completionKeymap, ...defaultKeymap, ...historyKeymap]),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) onChange(update.state.doc.toString())
        })
      ]
    })
  })
  return {
    view,
    getSql: () => view.state.doc.toString(),
    setSql: (value: string) => {
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: value } })
    },
    getSelection: () => ({
      from: view.state.selection.main.from,
      to: view.state.selection.main.to
    }),
    setContext: (nextEngine: Engine, schema: Record<string, string[]>, nextResourceType?: string) => {
      view.dispatch({
        effects: language.reconfigure(sql({ dialect: dialect(nextEngine, nextResourceType), upperCaseKeywords: true, schema }))
      })
    },
    focus: () => view.focus(),
    destroy: () => view.destroy()
  }
}
