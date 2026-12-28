//go:build !windows

package app

import (
	"os/exec"
	"syscall"
)

func detach(cmd *exec.Cmd) { cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true} }

// HideConsole does nothing on this OS.
func HideConsole() {}
