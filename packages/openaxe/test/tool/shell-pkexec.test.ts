import { describe, expect, test } from "bun:test"
import { needsPkexec, wrapWithPkexec } from "../../src/tool/shell/shell"

describe("needsPkexec", () => {
  test("detects elevated commands at the head", () => {
    expect(needsPkexec("sudo systemctl status nginx")).toBe(true)
    expect(needsPkexec("pkexec pacman -Q nginx")).toBe(true)
    expect(needsPkexec("doas reboot")).toBe(true)
    expect(needsPkexec("  sudo ls /root")).toBe(true)
  })

  test("ignores sudo mentioned outside the command head", () => {
    expect(needsPkexec("echo sudo")).toBe(false)
    expect(needsPkexec("grep sudo file.txt")).toBe(false)
    expect(needsPkexec(`cat > config << 'EOF'\n"sudo systemctl *": "allow"\nEOF`)).toBe(false)
    expect(needsPkexec("cd /tmp && sudo ls")).toBe(false)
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
