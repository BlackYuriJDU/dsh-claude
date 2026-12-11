/**
 * Gate for the invariant `FALLBACK_LOCALE` rests on: `en` is the key-set
 * source of truth, and every shipped `pt` dictionary declares only keys its
 * `en` counterpart declares.
 *
 * The locale runtime resolves a key through the active locale, then through
 * the single fallback locale (`en`), then surfaces the key itself. A `pt`
 * dictionary may be partial, because a missing `pt` key resolves through
 * `en`. A `pt` key absent from `en` is dead copy that no English reader can
 * see, and a `pt` dictionary with no `en` counterpart leaves English readers
 * with bare keys; this gate fails on both instead of waiting for the bare key
 * to reach a UI ([locale decision](../.agents/notes/implemented/simplification/2026-09-16-drop-zh-locale-dictionaries.md)).
 *
 * Discovery is deliberately broad, because a gate that silently narrows is
 * worse than no gate. It sweeps every workspace package (not just
 * `packages/client`), reads dictionaries wherever they are declared —
 * `locales.ts`, a `locales/` directory, or inline in the plugin body — and
 * pairs `pt` with `en` within one module first, then across sibling files.
 */

import type { Dirent } from 'node:fs'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

const root = fileURLToPath(new URL('..', import.meta.url))

/** Repo-relative path with `/` separators, so messages and suffix tests match on every OS. */
function relative(file: string): string {
  return file.slice(root.length).replaceAll('\\', '/')
}

/** Every `.ts` source file under each workspace package's `src`, excluding declarations. */
function sourceFiles(): string[] {
  const files: string[] = []
  const packagesRoot = resolve(root, 'packages')
  for (const group of directories(packagesRoot)) {
    for (const pkg of directories(resolve(packagesRoot, group))) {
      walk(resolve(packagesRoot, group, pkg, 'src'), files)
    }
  }
  return files.sort()
}

/** Immediate subdirectory names, or none when the path is not a directory. */
function directories(dir: string): string[] {
  return readEntries(dir).filter(entry => entry.isDirectory()).map(entry => entry.name)
}

/**
 * Directory entries, treating only a genuinely absent directory as empty.
 * Any other failure (`EACCES`, I/O) rethrows: silently reading it as "absent"
 * would narrow the sweep and let the gate pass while checking less.
 * @param dir - absolute directory path.
 * @returns entries, or none when the directory does not exist.
 */
function readEntries(dir: string): Dirent[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

function walk(dir: string, out: string[]): void {
  for (const entry of readEntries(dir)) {
    const full = resolve(dir, entry.name)
    if (entry.isDirectory()) walk(full, out)
    else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) out.push(full)
  }
}

/** One discovered dictionary: which file and export name declared it. */
interface Dictionary {
  /** Repo-relative declaring file. */
  file: string
  /** Export name, or the registration site for an inline literal. */
  name: string
  /** Declared keys, sorted. */
  keys: string[]
}

/**
 * Keys of every top-level `export const <name> = { ... }` object literal whose
 * name identifies a locale dictionary, plus inline `register(ns, locale, {...})`
 * literals. Read from the AST so the gate never executes package code.
 * @param file - absolute path of a candidate module.
 * @returns discovered dictionaries, keyed by locale-bearing name.
 */
function dictionariesIn(file: string): Dictionary[] {
  const text = readFileSync(file, 'utf8')
  // Cheap pre-filter: parsing every package source is wasteful. The pattern
  // must admit every shape `localeOf` accepts, or a file would be skipped
  // before parsing — the silent narrowing this gate exists to prevent. A bare
  // `\b(pt|en)\b` misses `ptSettings`/`accessPt`, because `\b` does not hold
  // between `t` and an uppercase letter.
  if (!/\b(pt|en)\b|\b(pt|en)[A-Z]|(Pt|En)\b/.test(text)) return []
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.ESNext, true)
  const found: Dictionary[] = []
  const rel = relative(file)

  // Module-scope variable declarations, keyed by name. A 3-arg
  // `register(NS, 'pt'|'en', dict)` whose third argument is an identifier —
  // e.g. a local dictionary variable rather than an inline literal — resolves
  // through here so the gate still verifies its symmetry.
  const moduleConsts = new Map<string, ts.Expression>()
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement)) continue
    for (const decl of statement.declarationList.declarations) {
      if (ts.isIdentifier(decl.name) && decl.initializer !== undefined) {
        moduleConsts.set(decl.name.text, decl.initializer)
      }
    }
  }

  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement)) continue
    if (statement.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword) !== true) continue
    for (const decl of statement.declarationList.declarations) {
      if (!ts.isIdentifier(decl.name)) continue
      const literal = unwrap(decl.initializer)
      if (literal === undefined || !ts.isObjectLiteralExpression(literal)) continue
      if (localeOf(decl.name.text) === undefined) continue
      found.push({ file: rel, name: decl.name.text, keys: keysOf(literal) })
    }
  }

  // A 3-arg `register(ns, 'pt'|'en', dict)` call whose dictionary argument we
  // cannot turn into an object literal. We refuse instead of skipping: a
  // registration we cannot measure is exactly the silent narrowing this gate
  // exists to catch.
  const refuse = (ns: string, tag: string, why: string): never => {
    throw new Error(`cannot verify register('${ns}', '${tag}', ...) in ${rel}: ${why}`)
  }

  // Inline registrations, two shapes. A `[['pt', {...}], ['en', {...}]]` pair
  // handed to a registration loop keys off the enclosing array; separate
  // `register(NS, 'pt', {...})` / `register(NS, 'en', {...})` calls key off the
  // namespace argument, so the two calls pair with each other.
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression
      const name = ts.isPropertyAccessExpression(callee)
        ? callee.name.text
        : ts.isIdentifier(callee) && callee.text === 'register' ? 'register' : undefined
      if (name === 'register' && node.arguments.length >= 3) {
        const [ns, tag, dict] = node.arguments
        if (ns === undefined || tag === undefined || !ts.isStringLiteral(tag)) return
        if (tag.text !== 'pt' && tag.text !== 'en') return
        const raw = unwrap(dict)
        const literal = raw !== undefined && ts.isIdentifier(raw)
          ? (() => {
            const resolved = moduleConsts.get(raw.text)
            return resolved === undefined ? undefined : unwrap(resolved)
          })()
          : raw
        const why = raw !== undefined && ts.isIdentifier(raw)
          ? `third argument ${raw.text} does not resolve to an inline or module-scope object literal`
          : 'third argument is neither an object literal nor a resolvable dictionary variable'
        if (literal === undefined || !ts.isObjectLiteralExpression(literal)) {
          // The dictionary argument must resolve to an object literal; the
          // gate refuses rather than skips, so the symmetry it verifies never
          // silently narrows.
          refuse(ns.getText(source), tag.text, why)
        }
        const dictionary: ts.ObjectLiteralExpression = literal as ts.ObjectLiteralExpression
        // The namespace expression's source text identifies the pair, so the
        // pt and en calls for one namespace meet and calls for different
        // namespaces stay apart.
        found.push({ file: rel, name: `${tag.text}@register:${ns.getText(source)}`, keys: keysOf(dictionary) })
      }
    }
    if (ts.isArrayLiteralExpression(node) && node.elements.length === 2) {
      const site = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1
      for (const element of node.elements) {
        if (!ts.isArrayLiteralExpression(element) || element.elements.length !== 2) continue
        const [tag, dict] = element.elements
        const literal = unwrap(dict)
        if (tag === undefined || !ts.isStringLiteral(tag)) continue
        if (literal === undefined || !ts.isObjectLiteralExpression(literal)) continue
        if (tag.text !== 'pt' && tag.text !== 'en') continue
        found.push({ file: rel, name: `${tag.text}@inline:${site}`, keys: keysOf(literal) })
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return found
}

/** Declared property names of an object literal, sorted. */
function keysOf(literal: ts.ObjectLiteralExpression): string[] {
  const keys: string[] = []
  for (const prop of literal.properties) {
    if (!ts.isPropertyAssignment(prop)) continue
    if (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) keys.push(prop.name.text)
  }
  return keys.sort()
}

/** Look through `satisfies`/`as`/parenthesized wrappers to the literal. */
function unwrap(node: ts.Expression | undefined): ts.Expression | undefined {
  let current = node
  while (
    current !== undefined
    && (ts.isSatisfiesExpression(current) || ts.isAsExpression(current) || ts.isParenthesizedExpression(current))
  ) {
    current = current.expression
  }
  return current
}

/**
 * The locale a dictionary name declares, and the namespace-ish remainder that
 * identifies which pair it belongs to. `pt`/`en`, `ptSettings`/`enSettings`,
 * and `settingsPt`/`settingsEn` are the accepted shapes. A name-prefix
 * shape requires an uppercase ASCII letter at the third position (`[A-Z]`),
 * matching the admission of the cheap pre-filter, so `pt2Foo`/`pt_probe`
 * cannot be treated as dictionaries in one place and skipped in another.
 * @param name - export name or synthetic inline name.
 * @returns locale plus pair key, or undefined when the name names no locale.
 */
function localeOf(name: string): { locale: 'pt' | 'en'; pair: string } | undefined {
  for (const locale of ['pt', 'en'] as const) {
    const other = locale === 'pt' ? 'Pt' : 'En'
    if (name === locale) return { locale, pair: '' }
    // Synthetic names for inline shapes carry their own pair key after the
    // first ':' (the enclosing array's line, or the namespace expression).
    if (name.startsWith(`${locale}@`)) return { locale, pair: name.slice(name.indexOf(':')) }
    if (name.startsWith(locale) && name.length > 2 && /[A-Z]/.test(name[2] ?? '')) {
      return { locale, pair: name.slice(2) }
    }
    if (name.endsWith(other)) return { locale, pair: name.slice(0, -2) }
  }
  return undefined
}

/**
 * Compare every pt dictionary with its en counterpart. A pt dictionary pairs
 * with the same-file en of its pair key; otherwise with the single sibling-file
 * en of that key in the same directory.
 * @param perFile - dictionaries by repo-relative declaring file.
 * @returns the problems found and how many pairs were compared.
 */
function pairProblems(perFile: ReadonlyMap<string, Dictionary[]>): { problems: string[]; comparedPairs: number } {
  const problems: string[] = []
  let comparedPairs = 0
  for (const [rel, dicts] of [...perFile].sort()) {
    for (const pt of dicts) {
      const parsed = localeOf(pt.name)
      if (parsed?.locale !== 'pt') continue
      const matches = (other: Dictionary): boolean => {
        const otherParsed = localeOf(other.name)
        return otherParsed?.locale === 'en' && otherParsed.pair === parsed.pair
      }
      let candidates = dicts.filter(matches)
      if (candidates.length === 0) {
        candidates = [...perFile]
          .filter(([otherRel]) => otherRel !== rel && dirname(otherRel) === dirname(rel))
          .flatMap(([, otherDicts]) => otherDicts.filter(matches))
      }
      const en = candidates[0]
      if (en === undefined || candidates.length > 1) {
        problems.push(`${rel} declares ${pt.name} with ${candidates.length} en counterparts for pair '${parsed.pair}'`)
        continue
      }
      comparedPairs++
      const ptOnly = pt.keys.filter(k => !en.keys.includes(k))
      if (ptOnly.length > 0) problems.push(`${pt.file} ${pt.name} has keys absent from ${en.name}: ${ptOnly.join(', ')}`)
    }
  }
  return { problems, comparedPairs }
}

describe('shipped locale dictionaries', () => {
  it('declares every pt key in its en counterpart, so the fallback locale always resolves', () => {
    const files = sourceFiles()
    // Guard the discovery itself: an empty or narrowed sweep would pass every
    // assertion below while checking nothing.
    expect(files.length).toBeGreaterThan(500)

    const perFile = new Map<string, Dictionary[]>()
    for (const file of files) {
      const dicts = dictionariesIn(file)
      if (dicts.length > 0) perFile.set(relative(file), dicts)
    }

    const { problems, comparedPairs } = pairProblems(perFile)

    // The shipped pt dictionary count only grows; a collapse means discovery
    // or pairing broke, which would hide real asymmetry.
    expect(comparedPairs).toBeGreaterThan(10)
    expect(problems).toEqual([])
  })
})

describe('pairProblems', () => {
  const dict = (file: string, name: string, keys: string[]): Dictionary => ({ file, name, keys })

  it('accepts a partial pt dictionary whose keys all exist in en', () => {
    const perFile = new Map([['a/locales.ts', [dict('a/locales.ts', 'en', ['x', 'y']), dict('a/locales.ts', 'pt', ['x'])]]])
    expect(pairProblems(perFile)).toEqual({ problems: [], comparedPairs: 1 })
  })

  it('rejects a pt key absent from en', () => {
    const perFile = new Map([['a/locales.ts', [dict('a/locales.ts', 'en', ['x']), dict('a/locales.ts', 'pt', ['x', 'onlyPt'])]]])
    expect(pairProblems(perFile).problems).toEqual(['a/locales.ts pt has keys absent from en: onlyPt'])
  })

  it('rejects a pt dictionary with no en counterpart', () => {
    const perFile = new Map([['a/locales.ts', [dict('a/locales.ts', 'pt', ['x'])]]])
    expect(pairProblems(perFile).problems).toEqual(["a/locales.ts declares pt with 0 en counterparts for pair ''"])
  })

  it('rejects a pt dictionary with several sibling-file en counterparts', () => {
    const perFile = new Map([
      ['a/pt.ts', [dict('a/pt.ts', 'pt', ['x'])]],
      ['a/en1.ts', [dict('a/en1.ts', 'en', ['x'])]],
      ['a/en2.ts', [dict('a/en2.ts', 'en', ['x'])]],
    ])
    expect(pairProblems(perFile).problems).toEqual(["a/pt.ts declares pt with 2 en counterparts for pair ''"])
  })
})
