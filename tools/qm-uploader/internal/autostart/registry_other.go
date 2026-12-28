//go:build !windows

package autostart

func (registryRun) exists(string) bool  { return false }
func (registryRun) remove(string) error { return nil }
