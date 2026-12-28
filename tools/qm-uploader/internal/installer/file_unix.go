//go:build !windows

package installer

import (
	"os"
	"syscall"
)

func fileNumber(_ *os.File, info os.FileInfo) (volume, number uint64, err error) {
	stat := info.Sys().(*syscall.Stat_t)
	return uint64(stat.Dev), uint64(stat.Ino), nil
}
