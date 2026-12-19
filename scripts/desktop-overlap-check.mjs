// Compile a throwaway WinForms app so three kinds of same-binary windows can be distinguished by their actual owner.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { join } from 'node:path'
import { readFile, writeFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { nativeImage } from 'electron'

const source = `
using System;
using System.Drawing;
using System.IO;
using System.Windows.Forms;
class Fixture {
  static Form Window(string name, Color color, Rectangle bounds) {
    Form f = new Form { Text = "Worktree check " + name, BackColor = color, FormBorderStyle = FormBorderStyle.None,
      StartPosition = FormStartPosition.Manual, Bounds = bounds };
    f.Click += delegate { File.AppendAllText("hits", name + " "); };
    return f;
  }
  [STAThread] static void Main(string[] args) {
    var a = new Rectangle(120, 120, 420, 260);
    if (args.Length > 0) {
      Application.Run(Window("cover", Color.Red, a));
      return;
    }
    var target = Window("target", Color.Lime, a);
    var popup = Window("popup", Color.Blue, new Rectangle(155, 155, 110, 80));
    var sibling = Window("sibling", Color.Red, new Rectangle(330, 120, 300, 260));
    target.Shown += delegate { popup.Show(target); sibling.Show(); };
    Application.Run(target);
  }
}
`

export async function checkOverlap({ folder, until, ok, refusedWith }) {
  const exe = join(folder, 'WorktreeCheck.exe')
  const code = join(folder, 'WorktreeCheck.cs')
  await writeFile(code, source)
  execFileSync(join(process.env.SystemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    ['/nologo', '/target:winexe', '/out:' + exe, code], { cwd: folder, windowsHide: true })
  const children = []
  const launch = (...args) => {
    const child = spawn(exe, args, { cwd: folder, stdio: 'ignore' })
    children.push(child)
    return child.pid
  }
  const list = async (pid, name) => until(async () => (await ok('windows')).windows
    .find(w => w.pid === pid && w.title === 'Worktree check ' + name), name)
  const focus = async window => {
    assert.equal((await ok('focus', window.id)).focused, true)
    await delay(400)
  }
  const hits = async () => readFile(join(folder, 'hits'), 'utf8').catch(() => '')
  const rgb = (shot, x, y) => {
    const image = nativeImage.createFromPath(shot.path)
    return [...image.toBitmap().subarray((y * shot.width + x) * 4, (y * shot.width + x) * 4 + 3)].reverse()
  }
  try {
    const pid = launch()
    const target = await list(pid, 'target')
    const popup = await list(pid, 'popup')
    const sibling = await list(pid, 'sibling')
    assert.equal(popup.owner, target.id)
    assert.notEqual(sibling.owner, target.id)
    assert.ok(target.processCreated)
    assert.equal(popup.processCreated, target.processCreated)
    await focus(sibling)
    const partial = await ok('screenshot', target.id)
    assert.equal(partial.coverage, 'partial')
    assert.match(partial.hint, /focus/i)
    const x = Math.floor(partial.width * 0.8), y = Math.floor(partial.height * 0.7)
    const px = Math.round(popup.bounds.x + popup.bounds.width / 2 - target.bounds.x)
    const py = Math.round(popup.bounds.y + popup.bounds.height / 2 - target.bounds.y)
    assert.deepEqual(rgb(partial, x, y), [17, 17, 17])
    assert.deepEqual(rgb(partial, px, py), [0, 0, 255])
    await refusedWith(/different window/, 'click', partial.frameId, String(x), String(y))
    await refusedWith(/different window/, 'drag', partial.frameId, String(x), String(y), '50', String(y))
    await refusedWith(/different window/, 'drag', partial.frameId, '50', String(y), String(x), String(y))
    assert.equal(await hits(), '')
    await ok('click', partial.frameId, String(px), String(py))
    await until(async () => await hits() === 'popup ', 'owned popup receives click')
    const cover = await list(launch('cover'), 'cover')
    assert.notEqual(cover.pid, target.pid)
    await focus(cover)
    const full = await ok('screenshot', target.id)
    assert.equal(full.coverage, 'full')
    assert.equal(full.maskedPixels, full.width * full.height)
    assert.deepEqual(rgb(full, x, y), [17, 17, 17])
    await refusedWith(/different window/, 'click', full.frameId, String(x), String(y))
    assert.equal(await hits(), 'popup ')
    await focus(target)
    const clear = await ok('screenshot', target.id)
    assert.equal(clear.coverage, 'clear')
    assert.deepEqual(rgb(clear, x, y), [0, 255, 0])
    await ok('click', clear.frameId, String(x), String(y))
    await until(async () => await hits() === 'popup target ', 'fresh frame clicks only the target')
    console.log('[desktop-control] sibling, popup, full cover and focus recovery passed')
  } finally {
    await Promise.all(children.map(async child => {
      if (child.exitCode !== null || child.signalCode !== null) return
      const exited = once(child, 'exit')
      child.kill()
      await exited
    }))
  }
}
