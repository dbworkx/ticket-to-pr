// Everything the worker does on the machine itself: files in the workspace, git and gh.
// A swappable object, so tests run without real files and commands.
import { execFile } from 'node:child_process'
import { access, appendFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { delimiter, dirname, isAbsolute, join } from 'node:path'

export type RunResult = { code: number; stdout: string; stderr: string }

/** Orca started from the Dock or Finder has a short PATH: add the usual places for gh and git. */
const EXTRA_PATH = process.platform === 'win32' ? [] : ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin']

function env(): NodeJS.ProcessEnv {
  const path = [process.env.PATH ?? '', ...EXTRA_PATH].filter(Boolean).join(delimiter)
  return { ...process.env, PATH: path }
}

export const sys = {
  async exists(path: string): Promise<boolean> {
    try {
      await access(path)
      return true
    } catch {
      return false
    }
  },

  async read(path: string): Promise<string> {
    try {
      return await readFile(path, 'utf8')
    } catch {
      return ''
    }
  },

  async mkdir(path: string): Promise<void> {
    await mkdir(path, { recursive: true })
  },

  async write(path: string, text: string): Promise<void> {
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, text, 'utf8')
  },

  run(cmd: string, args: string[], cwd: string, timeoutMs = 120_000): Promise<RunResult> {
    return new Promise((resolve) => {
      execFile(cmd, args, { cwd, env: env(), timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
        const code = err ? (typeof err.code === 'number' ? err.code : 1) : 0
        resolve({ code, stdout: String(stdout), stderr: String(stderr || (err && !stderr ? err.message : '')) })
      })
    })
  },

  /** Never commit .ardea/: add it to the repo's shared exclude file. */
  async excludeArdea(worktree: string): Promise<void> {
    const res = await sys.run('git', ['rev-parse', '--git-common-dir'], worktree)
    if (res.code !== 0) return
    const common = res.stdout.trim()
    const file = join(isAbsolute(common) ? common : join(worktree, common), 'info', 'exclude')
    const current = await sys.read(file)
    if (current.split(/\r?\n/).some((l) => l.trim() === '.ardea/')) return
    await mkdir(dirname(file), { recursive: true })
    await appendFile(file, `${current && !current.endsWith('\n') ? '\n' : ''}.ardea/\n`)
  }
}

export type Sys = typeof sys
