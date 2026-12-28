package installer

import (
	"os"
	"syscall"
)

func fileNumber(f *os.File, _ os.FileInfo) (volume, number uint64, err error) {
	var file syscall.ByHandleFileInformation
	err = syscall.GetFileInformationByHandle(syscall.Handle(f.Fd()), &file)
	return uint64(file.VolumeSerialNumber), (uint64(file.FileIndexHigh) << 32) | uint64(file.FileIndexLow), err
}
