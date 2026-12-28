//go:build windows

package autostart

import (
	"errors"
	"fmt"
	"os"
	"syscall"
	"unsafe"
)

const runKey = `Software\Microsoft\Windows\CurrentVersion\Run`

var deleteRunValue = syscall.NewLazyDLL("advapi32.dll").NewProc("RegDeleteValueW")

func (registryRun) exists(name string) bool {
	key, err := openRunKey(syscall.KEY_QUERY_VALUE)
	if err != nil {
		return false
	}
	defer syscall.RegCloseKey(key)
	value, _ := syscall.UTF16PtrFromString(name)
	var size uint32
	return syscall.RegQueryValueEx(key, value, nil, nil, nil, &size) == nil
}

func (registryRun) remove(name string) error {
	key, err := openRunKey(syscall.KEY_SET_VALUE)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("open the old Windows login key: %w", err)
	}
	defer syscall.RegCloseKey(key)

	value, _ := syscall.UTF16PtrFromString(name)
	result, _, _ := deleteRunValue.Call(uintptr(key), uintptr(unsafe.Pointer(value)))
	err = syscall.Errno(result)
	if result == 0 || errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return fmt.Errorf("remove the old Windows login entry: %w", err)
}

func openRunKey(access uint32) (syscall.Handle, error) {
	path, _ := syscall.UTF16PtrFromString(runKey)
	var key syscall.Handle
	err := syscall.RegOpenKeyEx(syscall.HKEY_CURRENT_USER, path, 0, access, &key)
	return key, err
}
