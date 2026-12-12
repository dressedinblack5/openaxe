import { describe, expect, test } from "bun:test"
import { canAutoPkexec, needsPkexec, wrapWithPkexec } from "../../src/tool/shell/shell"

describe("needsPkexec", () => {
  test("detects elevated commands at the head", () => {
    const expected = process.platform !== "win32"
    expect(needsPkexec("sudo systemctl status nginx")).toBe(expected)
    expect(needsPkexec("pkexec pacman -Q nginx")).toBe(expected)
    expect(needsPkexec("doas reboot")).toBe(expected)
    expect(needsPkexec("  sudo ls /root")).toBe(expected)
  })

  test("ignores sudo mentioned outside the command head", () => {
    expect(needsPkexec("echo sudo")).toBe(false)
    expect(needsPkexec("grep sudo file.txt")).toBe(false)
    expect(needsPkexec(`cat > config << 'EOF'\n"sudo systemctl *": "allow"\nEOF`)).toBe(false)
    expect(needsPkexec("cd /tmp && sudo ls")).toBe(false)
  })
})

describe("canAutoPkexec", () => {
  test("is false without a graphical session", () => {
    const display = process.env.DISPLAY
    const wayland = process.env.WAYLAND_DISPLAY
    delete process.env.DISPLAY
    delete process.env.WAYLAND_DISPLAY
    try {
      expect(canAutoPkexec()).toBe(false)
    } finally {
      if (display === undefined) delete process.env.DISPLAY
      else process.env.DISPLAY = display
      if (wayland === undefined) delete process.env.WAYLAND_DISPLAY
      else process.env.WAYLAND_DISPLAY = wayland
    }
  })
})

describe("wrapWithPkexec", () => {
  test("replaces sudo/doas with pkexec", () => {
    expect(wrapWithPkexec("sudo systemctl status nginx")).toBe("pkexec systemctl status nginx")
    expect(wrapWithPkexec("doas reboot")).toBe("pkexec reboot")
  })

  test("does not double-wrap pkexec", () => {
    expect(wrapWithPkexec("pkexec pacman -Q nginx")).toBe("pkexec pacman -Q nginx")
  })
})
