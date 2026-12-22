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

const dark = typeof document !== 'undefined' && document.documentElement.classList.contains('dark')

const theme = EditorView.theme({
  '&': {
    height: '100%',
    color: 'var(--orca-foreground)',
    backgroundColor: 'var(--orca-background)',
    fontSize: '12px'
  },
  '.cm-scroller': { fontFamily: 'var(--orca-font-mono)', lineHeight: '1.55', overflow: 'auto' },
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

function dialect(engine: Engine) {
  if (engine === 'mysql') return MySQL
  if (engine === 'postgres') return PostgreSQL
  return SQLite
}

export type EditorHandle = {
  view: EditorView
  getSql(): string
  setSql(value: string): void
  getSelection(): { from: number; to: number }
  setContext(engine: Engine, schema: Record<string, string[]>): void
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
  initialSchema: Record<string, string[]> = {}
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
        language.of(sql({ dialect: dialect(engine), upperCaseKeywords: true, schema: initialSchema })),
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
    setContext: (nextEngine: Engine, schema: Record<string, string[]>) => {
      view.dispatch({
        effects: language.reconfigure(sql({ dialect: dialect(nextEngine), upperCaseKeywords: true, schema }))
      })
    },
    focus: () => view.focus(),
    destroy: () => view.destroy()
  }
}
