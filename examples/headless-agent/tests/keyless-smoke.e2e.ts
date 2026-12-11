import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { LOADER_SMOKE_TEST_TIMEOUT_MS, runLoaderSmoke } from '@deepseek-ai/dsh-loader-smoke'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { createZstdFrameDecoder, scanZstdFrames } from '@deepseek-ai/dsh-session-persistence-jsonl/src/zstd.ts'

const binScript = fileURLToPath(new URL('./fixtures/headless-driver.ts', import.meta.url))
const configPath = fileURLToPath(new URL('./fixtures/cli.cordis.yml', import.meta.url))
const tsconfigPath = fileURLToPath(new URL('../../../tsconfig.json', import.meta.url))

/**
 * Decode every Zstandard frame of a persisted log, independent of how many
 * frames the running Node release's one-shot API decodes.
 * @param compressed - the `.jsonl.zstd` file bytes.
 * @returns the log's JSONL records, in file order.
 */
function persistedRecords(compressed: Buffer): Record<string, unknown>[] {
  const scan = scanZstdFrames(compressed)
  expect(scan.tornStart).toBeUndefined()
  const decoder = createZstdFrameDecoder()
  const text: string[] = []
  try {
    for (const frame of decoder.decode(compressed, scan.frames)) text.push(frame.toString())
  } finally {
    decoder.close()
  }
  return text.join('').split('\n').filter(line => line !== '').map(line => JSON.parse(line) as Record<string, unknown>)
}

describe('headless-agent keyless smoke', () => {
  it('boots the real Loader tree, runs a real bash tool round trip, and persists the turn', async () => {
    let persisted: Record<string, unknown>[] = []
    const { stdout, stderr } = await runLoaderSmoke({
      label: 'headless-agent',
      tempDirPrefix: 'headless-agent-smoke-',
      binScript,
      libBinScript: binScript,
      configPath,
      binArgs: [configPath, 'prove the tool path'],
      tsconfigPath,
      inspect: async (cwd) => {
        const files = await readdir(cwd, { recursive: true })
        const relativePath = files.find(file => file.endsWith('.jsonl.zstd'))
        if (relativePath === undefined) return
        const compressed = await readFile(join(cwd, relativePath))
        expect(compressed.subarray(0, 4).toString('hex')).toBe('28b52ffd')
        // The log is JSONL across several zstd frames; every record must parse.
        persisted = persistedRecords(compressed)
      },
    })
    const lines = stdout.trimEnd().split('\n').map(line => JSON.parse(line) as Record<string, unknown>)
    const events = lines.slice(0, -1).map(line => line['event'] as SessionEvent)
    const result = lines.at(-1)
    expect(stderr).toBe('')
    expect(events.some(event => event.type === 'tool/call' && event.data.name === 'bash')).toBe(true)
    const toolResult = events.find(event => event.type === 'tool/result')
    expect(JSON.stringify(toolResult)).toContain('CLI_TOOL_ROUND_TRIP')
    expect(result).toMatchObject({
      type: 'result',
      usage: { inputTokens: 18, outputTokens: 8, cacheReadTokens: 2, reasoningTokens: 1 },
    })
    expect(String(result?.['output'])).toContain('CLI_TOOL_ROUND_TRIP')
    expect(persisted[0]).toMatchObject({ type: 'session' })
    const persistedText = JSON.stringify(persisted.slice(1))
    expect(persistedText).toContain('"type":"tool/call"')
    expect(persistedText).toContain('"type":"tool/result"')
    expect(persistedText).toContain('CLI_TOOL_ROUND_TRIP')
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)
})
