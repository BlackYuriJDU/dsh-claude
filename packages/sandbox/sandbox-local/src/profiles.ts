/**
 * Internal platform-profile builders for the local sandbox provider.
 *
 * @module @deepseek-ai/dsh-sandbox-local/profiles
 */

import { lstatSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, relative, isAbsolute } from 'node:path'
import { grantArgs as landlockGrantArgs } from '@deepseek-ai/node-addon-landlock-run'
import { writableRoots } from '@deepseek-ai/dsh-sandbox'
import type { SandboxPolicy } from '@deepseek-ai/dsh-sandbox'

/**
 * Credential locations under the user's home that confined commands never
 * need to read: SSH and GPG keys, cloud and cluster credentials, and token
 * files for git, npm, PyPI, and the GitHub CLI.
 */
export const CREDENTIAL_HOME_PATHS: readonly string[] = [
  '.ssh',
  '.gnupg',
  '.aws',
  '.azure',
  '.kube',
  '.docker',
  '.config/gcloud',
  '.config/gh',
  '.netrc',
  '.git-credentials',
  '.npmrc',
  '.pypirc',
]

/** One credential path that exists on this host, with the mount shape bwrap needs to hide it. */
export interface HiddenPath {
  /** Absolute path to hide. */
  path: string
  /** `dir` is covered by an empty tmpfs; `file` is covered by `/dev/null`. */
  kind: 'dir' | 'file'
}

/**
 * Resolve which {@link CREDENTIAL_HOME_PATHS} exist under `home`. bwrap can
 * only mount over an existing target, so missing entries are skipped.
 * Symlinks are skipped too: mounting over one would follow it to a target
 * outside the credential list.
 * @param home - home directory to resolve against.
 * @returns the existing credential directories and files.
 */
export function hiddenCredentialPaths(home: string = homedir()): HiddenPath[] {
  const hidden: HiddenPath[] = []
  for (const entry of CREDENTIAL_HOME_PATHS) {
    const path = join(home, entry)
    try {
      const stat = lstatSync(path)
      if (stat.isDirectory()) hidden.push({ path, kind: 'dir' })
      else if (stat.isFile()) hidden.push({ path, kind: 'file' })
    } catch {
      // Absent: nothing to hide.
    }
  }
  return hidden
}

/** True when `child` is `parent` or lies beneath it. */
function isWithin(parent: string, child: string): boolean {
  const rel = relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/**
 * Build the bwrap profile arguments for one file-effect policy. Every
 * confined mode also runs without network access (`--unshare-net`) and with
 * the host's credential paths covered, so a confined command can neither
 * read `~/.ssh`-style secrets nor send workspace files out. Credential masks
 * come after the workspace bind so they still apply when the workspace
 * contains them; a credential path that contains the workspace is left
 * visible, because hiding it would hide the workspace too.
 * @param policy - file-effect policy to express as bwrap mounts.
 * @param hidden - credential paths to cover; defaults to the host's existing ones.
 * @returns profile arguments before the trailing separator and command argv.
 */
export function bwrapProfileArgs(policy: SandboxPolicy, hidden: readonly HiddenPath[] = hiddenCredentialPaths()): string[] {
  const args = ['--ro-bind', '/', '/', '--dev', '/dev', '--unshare-pid', '--unshare-net', '--proc', '/proc', '--die-with-parent']
  if (policy.mode === 'workspace-write') {
    args.push('--tmpfs', '/tmp')
    args.push('--bind', policy.workspaceRoot, policy.workspaceRoot)
  }
  for (const { path, kind } of hidden) {
    if (isWithin(path, policy.workspaceRoot)) continue
    if (kind === 'dir') args.push('--tmpfs', path)
    else args.push('--ro-bind', '/dev/null', path)
  }
  return args
}

/**
 * Build the Landlock launcher grants for one file-effect policy. Landlock
 * grants are an allow-list under one readable root, so this profile cannot
 * carve credential paths out of it and does not restrict the network: the
 * Landlock rung governs file writes only.
 * @param policy - file-effect policy to express as Landlock allow-list grants.
 * @returns launcher grant arguments before the trailing separator and command argv.
 */
export function landlockProfileArgs(policy: SandboxPolicy): string[] {
  const readWrite = ['/dev/null']
  if (policy.mode === 'workspace-write') {
    readWrite.push('/tmp', policy.workspaceRoot)
  }
  return landlockGrantArgs({ readOnly: ['/'], readWrite })
}

/** Quote one path as an SBPL string literal. */
function sbplString(path: string): string {
  return `"${path.replaceAll('\\', String.raw`\\`).replaceAll('"', String.raw`\"`)}"`
}

/**
 * Build the sandbox-exec arguments and SBPL profile for one policy. The
 * writable roots come from the shared {@link writableRoots} helper (canonical,
 * deduplicated) so the Seatbelt grant and the in-process fs fence
 * (`@deepseek-ai/dsh-fs-sandbox`) can never drift apart. Like the bwrap
 * profile, it denies reads of the credential paths and outbound IP traffic;
 * local Unix sockets stay usable.
 * @param policy - file-effect policy to express as an SBPL profile.
 * @param home - home directory the credential paths resolve against.
 * @returns sandbox-exec arguments before the trailing separator and command argv.
 */
export function seatbeltProfileArgs(policy: SandboxPolicy, home: string = homedir()): string[] {
  const forms = ['(version 1)', '(allow default)', '(deny file-write*)', `(allow file-write* (literal ${sbplString('/dev/null')}))`]
  const roots = writableRoots(policy)
  if (roots.length > 0) {
    forms.push(`(allow file-write* ${roots.map(root => `(subpath ${sbplString(root)})`).join(' ')})`)
  }
  const credentials = CREDENTIAL_HOME_PATHS
    .map(entry => join(home, entry))
    .filter(path => !isWithin(path, policy.workspaceRoot))
  if (credentials.length > 0) {
    forms.push(`(deny file-read* ${credentials.map(path => `(subpath ${sbplString(path)})`).join(' ')})`)
  }
  forms.push('(deny network-outbound (remote ip "*:*"))')
  return ['-p', forms.join(' ')]
}
